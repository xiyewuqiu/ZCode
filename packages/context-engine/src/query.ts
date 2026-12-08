import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  ContextEngineLogger,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryResult,
  ContextSymbol,
} from "./contract.js";
import { mapLimit } from "./async.js";
import type { IndexData, IndexedFile } from "./indexData.js";
import { dirnamePosix, toWorkspaceRelative } from "./paths.js";
import { normalizeIdentifier, tokenizeQuery } from "./tokenizer.js";

const K1 = 1.2;
const B = 0.75;
const MAX_QUERY_TOKENS = 12;
const MAX_CANDIDATE_FILES = 120;
const MAX_SYMBOL_REFS_PER_TOKEN = 4_000;
const MAX_ITEMS_PER_FILE = 2;
const MAX_SNIPPET_LINES = 60;
const MAX_SNIPPET_CHARS = 8_000;
const READ_CONCURRENCY = 4;

export interface QueryRuntimeOptions {
  maxFileBytes: number;
  logger: ContextEngineLogger;
}

interface SymbolHit {
  symbol: ContextSymbol;
  bonus: number;
}

interface FileCandidate {
  path: string;
  baseScore: number;
  symbolScore: number;
}

export async function queryIndex(
  data: IndexData,
  input: ContextQueryInput,
  options: QueryRuntimeOptions,
): Promise<ContextQueryResult> {
  const tokens = tokenizeQuery(input.query).slice(0, MAX_QUERY_TOKENS);
  if (tokens.length === 0 || data.fileList.length === 0) {
    return { items: [], total: 0 };
  }
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 10)));
  const normalizedQuery = normalizeIdentifier(input.query);
  const proximity = buildProximity(input.workspacePath, input.focusFiles ?? []);
  const proximityFor = (filePath: string): number => {
    const direct = proximity.get(filePath);
    if (direct !== undefined) {
      return direct;
    }
    return proximity.get(dirnamePosix(filePath)) ?? 0;
  };

  const fileScores = scoreFilesByBm25(data, tokens);
  const hitsByFile = collectSymbolHits(data, tokens, normalizedQuery);

  const candidatePaths = new Set<string>([...fileScores.keys(), ...hitsByFile.keys()]);
  const candidates: FileCandidate[] = [];
  for (const path of candidatePaths) {
    const hits = hitsByFile.get(path) ?? [];
    let symbolScore = 0;
    for (const hit of hits) {
      symbolScore += hit.bonus;
    }
    const baseScore = (fileScores.get(path) ?? 0) + proximityFor(path);
    if (baseScore <= 0 && symbolScore <= 0) {
      continue;
    }
    candidates.push({ path, baseScore, symbolScore });
  }
  candidates.sort((left, right) => {
    const delta = right.baseScore + right.symbolScore - (left.baseScore + left.symbolScore);
    if (delta !== 0) {
      return delta;
    }
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });

  const ranked = candidates.slice(0, MAX_CANDIDATE_FILES);
  const groups = await mapLimit<FileCandidate, ContextQueryItem[]>(
    ranked,
    READ_CONCURRENCY,
    async (candidate) => {
    const file = data.files.get(candidate.path);
    if (!file) {
      return [];
    }
    const lines = await readSourceLines(input.workspacePath, candidate.path, options.maxFileBytes);
    if (!lines) {
      options.logger.debug(`context-engine: cannot read ${candidate.path} for query snippet`);
      return [];
    }
    return buildItems(candidate, file, lines, hitsByFile.get(candidate.path) ?? [], tokens);
  });

  const deduped = new Map<string, ContextQueryItem>();
  for (const group of groups) {
    if (!group) {
      continue;
    }
    for (const item of group) {
      const key = `${item.filePath}:${item.startLine}:${item.endLine}:${item.symbolName ?? ""}`;
      const existing = deduped.get(key);
      if (!existing || existing.score < item.score) {
        deduped.set(key, item);
      }
    }
  }

  const items = [...deduped.values()].sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    if (left.filePath !== right.filePath) {
      return left.filePath < right.filePath ? -1 : 1;
    }
    return left.startLine - right.startLine;
  });

  // 同一文件内重叠的片段只保留得分更高者（例如 class 片段已覆盖其方法）。
  const selected: ContextQueryItem[] = [];
  const rangesByFile = new Map<string, Array<[number, number]>>();
  for (const item of items) {
    const ranges = rangesByFile.get(item.filePath) ?? [];
    const overlaps = ranges.some(
      ([startLine, endLine]) => item.startLine <= endLine && item.endLine >= startLine,
    );
    if (overlaps) {
      continue;
    }
    ranges.push([item.startLine, item.endLine]);
    rangesByFile.set(item.filePath, ranges);
    selected.push(item);
  }

  return { items: selected.slice(0, limit), total: selected.length };
}

function scoreFilesByBm25(data: IndexData, tokens: readonly string[]): Map<string, number> {
  const scores = new Map<string, number>();
  const documentCount = data.fileList.length;
  const averageLength = data.averageDocumentLength > 0 ? data.averageDocumentLength : 1;

  for (const token of tokens) {
    const postings = data.invertedIndex.get(token);
    if (!postings || postings.size === 0) {
      continue;
    }
    const documentFrequency = postings.size;
    const idf = Math.log(
      1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5),
    );
    for (const [filePath, frequency] of postings) {
      const file = data.files.get(filePath);
      if (!file) {
        continue;
      }
      const denominator = frequency + K1 * (1 - B + B * (file.length / averageLength));
      if (denominator <= 0) {
        continue;
      }
      const contribution = (idf * frequency * (K1 + 1)) / denominator;
      scores.set(filePath, (scores.get(filePath) ?? 0) + contribution);
    }
  }
  return scores;
}

function collectSymbolHits(
  data: IndexData,
  tokens: readonly string[],
  normalizedQuery: string,
): Map<string, SymbolHit[]> {
  const bonusById = new Map<string, number>();
  const symbolById = new Map<string, ContextSymbol>();
  const fileById = new Map<string, string>();

  for (const token of tokens) {
    const refs = data.symbolTokenIndex.get(token);
    if (!refs) {
      continue;
    }
    const bounded = Math.min(refs.length, MAX_SYMBOL_REFS_PER_TOKEN);
    for (let index = 0; index < bounded; index += 1) {
      const ref = refs[index];
      if (!ref) {
        continue;
      }
      bonusById.set(ref.symbol.id, (bonusById.get(ref.symbol.id) ?? 0) + 1);
      symbolById.set(ref.symbol.id, ref.symbol);
      fileById.set(ref.symbol.id, ref.filePath);
    }
  }

  const hitsByFile = new Map<string, SymbolHit[]>();
  for (const [id, baseBonus] of bonusById) {
    const symbol = symbolById.get(id);
    const filePath = fileById.get(id);
    if (!symbol || !filePath) {
      continue;
    }
    let bonus = baseBonus;
    const normalizedName = normalizeIdentifier(symbol.name);
    if (normalizedQuery.length > 0 && normalizedName === normalizedQuery) {
      bonus += 10;
    } else if (normalizedQuery.length >= 3 && normalizedName.includes(normalizedQuery)) {
      bonus += 3;
    }
    if (symbol.exported) {
      bonus += 0.5;
    }
    const list = hitsByFile.get(filePath) ?? [];
    list.push({ symbol, bonus });
    hitsByFile.set(filePath, list);
  }
  return hitsByFile;
}

function buildItems(
  candidate: FileCandidate,
  file: IndexedFile,
  lines: readonly string[],
  hits: readonly SymbolHit[],
  queryTokens: readonly string[],
): ContextQueryItem[] {
  const items: ContextQueryItem[] = [];
  const chosen: SymbolHit[] = [];
  const seen = new Set<string>();

  const orderedHits = [...hits].sort((left, right) => right.bonus - left.bonus);
  for (const hit of orderedHits) {
    if (chosen.length >= MAX_ITEMS_PER_FILE) {
      break;
    }
    if (seen.has(hit.symbol.id)) {
      continue;
    }
    seen.add(hit.symbol.id);
    chosen.push(hit);
  }
  if (chosen.length === 0) {
    for (const symbol of fallbackSymbols(file)) {
      if (chosen.length >= MAX_ITEMS_PER_FILE) {
        break;
      }
      chosen.push({ symbol, bonus: 0 });
    }
  }

  for (const hit of chosen) {
    const startLine = Math.max(1, Math.min(hit.symbol.startLine, lines.length));
    const endLine = Math.min(
      Math.max(hit.symbol.endLine, startLine),
      lines.length,
      startLine + MAX_SNIPPET_LINES - 1,
    );
    const snippet = clampSnippet(lines.slice(startLine - 1, endLine).join("\n"));
    items.push({
      filePath: candidate.path,
      symbolName: hit.symbol.name,
      kind: hit.symbol.kind,
      startLine,
      endLine,
      signature: hit.symbol.signature,
      snippet,
      score: candidate.baseScore + hit.bonus + (hit.symbol.exported ? 0.4 : 0),
    });
  }

  if (items.length === 0) {
    const window = findTextWindow(lines, queryTokens);
    if (window) {
      items.push({
        filePath: candidate.path,
        startLine: window.startLine,
        endLine: window.endLine,
        snippet: clampSnippet(lines.slice(window.startLine - 1, window.endLine).join("\n")),
        score: candidate.baseScore * 0.6 + 0.1,
      });
    }
  }

  return items;
}

function fallbackSymbols(file: IndexedFile): ContextSymbol[] {
  const topLevel = file.symbols.filter(
    (symbol) => !symbol.containerName && symbol.kind !== "import" && symbol.kind !== "export",
  );
  const exported = topLevel.filter((symbol) => symbol.exported);
  const pool = exported.length > 0 ? exported : topLevel.length > 0 ? topLevel : file.symbols;
  return pool.slice(0, 2);
}

function findTextWindow(
  lines: readonly string[],
  tokens: readonly string[],
): { startLine: number; endLine: number } | null {
  const probes = tokens.slice(0, 4);
  if (probes.length === 0) {
    return null;
  }
  const scanLimit = Math.min(lines.length, 4_000);
  let found = -1;
  for (let index = 0; index < scanLimit; index += 1) {
    const line = lines[index]?.toLowerCase() ?? "";
    for (const probe of probes) {
      if (line.includes(probe)) {
        found = index;
        break;
      }
    }
    if (found >= 0) {
      break;
    }
  }
  if (found < 0) {
    if (lines.length === 0) {
      return null;
    }
    return { startLine: 1, endLine: Math.min(lines.length, MAX_SNIPPET_LINES) };
  }
  const startLine = Math.max(1, found + 1 - 6);
  return {
    startLine,
    endLine: Math.min(lines.length, startLine + MAX_SNIPPET_LINES - 1),
  };
}

function clampSnippet(snippet: string): string {
  if (snippet.length <= MAX_SNIPPET_CHARS) {
    return snippet;
  }
  return `${snippet.slice(0, MAX_SNIPPET_CHARS)}\n...`;
}

async function readSourceLines(
  workspacePath: string,
  filePath: string,
  maxFileBytes: number,
): Promise<string[] | null> {
  try {
    const buffer = await readFile(resolve(workspacePath, filePath));
    if (buffer.byteLength > maxFileBytes) {
      return null;
    }
    let source = buffer.toString("utf8");
    if (source.charCodeAt(0) === 0xfeff) {
      source = source.slice(1);
    }
    return source.split(/\r?\n/u);
  } catch {
    return null;
  }
}

/**
 * focus 邻接权重：focus 文件最强，其父目录逐级衰减。
 * 查询时按“文件本身 -> 所在目录”查表，避免每个候选重复做路径前缀计算。
 */
function buildProximity(
  workspacePath: string,
  focusFiles: readonly string[],
): Map<string, number> {
  const proximity = new Map<string, number>();
  const bump = (key: string, weight: number): void => {
    const current = proximity.get(key);
    if (current === undefined || current < weight) {
      proximity.set(key, weight);
    }
  };

  for (const focusFile of focusFiles) {
    const relativePath = toWorkspaceRelative(workspacePath, focusFile);
    if (!relativePath) {
      continue;
    }
    bump(relativePath, 6);
    let directory = dirnamePosix(relativePath);
    let weight = 3;
    while (directory !== "." && directory.length > 0) {
      bump(directory, weight);
      directory = dirnamePosix(directory);
      weight = Math.max(0.75, weight * 0.6);
    }
  }
  return proximity;
}
