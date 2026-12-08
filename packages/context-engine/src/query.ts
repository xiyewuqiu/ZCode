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
import { expandQuery, type WeightedQueryTerm } from "./queryExpansion.js";
import {
  expandOneHopReferences,
  type ExpandedSymbol,
  type ExpansionSeed,
} from "./referenceExpansion.js";
import { normalizeIdentifier } from "./tokenizer.js";

const K1 = 1.2;
const B = 0.75;
const MAX_QUERY_TOKENS = 16;
const MAX_CANDIDATE_FILES = 120;
const MAX_SYMBOL_REFS_PER_TOKEN = 4_000;
const MAX_ITEMS_PER_FILE = 2;
const MAX_EXPANDED_ITEMS_PER_FILE = 1;
const MAX_SNIPPET_LINES = 60;
const MAX_SNIPPET_CHARS = 8_000;
const READ_CONCURRENCY = 4;

/** 符号/路径命中权重必须明显高于正文 BM25，才能压住注释和字符串里的偶然词。 */
const SYMBOL_TERM_BOOST = 12;
const SYMBOL_EXACT_QUERY_BONUS = 28;
const SYMBOL_EXACT_TERM_BONUS = 16;
const PATH_TERM_BOOST = 6;
const PATH_EXACT_BONUS = 20;
const EXPANSION_SCORE_RATIO = 0.6;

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
  const expanded = expandQuery(input.query);
  const terms = expanded.terms.slice(0, MAX_QUERY_TOKENS);
  if (terms.length === 0 || data.fileList.length === 0) {
    return { items: [], total: 0 };
  }
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 10)));
  const normalizedQuery = expanded.normalized;
  const proximity = buildProximity(input.workspacePath, input.focusFiles ?? []);
  const proximityFor = (filePath: string): number => {
    const direct = proximity.get(filePath);
    if (direct !== undefined) {
      return direct;
    }
    return proximity.get(dirnamePosix(filePath)) ?? 0;
  };

  const fileScores = scoreFilesByBm25(data, terms);
  const pathScores = scoreFilesByPath(data, terms, normalizedQuery);
  const hitsByFile = collectSymbolHits(data, terms, normalizedQuery, expanded.exactTokens);

  const candidatePaths = new Set<string>([
    ...fileScores.keys(),
    ...pathScores.keys(),
    ...hitsByFile.keys(),
  ]);
  const candidates: FileCandidate[] = [];
  for (const path of candidatePaths) {
    const hits = hitsByFile.get(path) ?? [];
    let symbolScore = 0;
    for (const hit of hits) {
      symbolScore += hit.bonus;
    }
    const baseScore =
      (fileScores.get(path) ?? 0) + (pathScores.get(path) ?? 0) + proximityFor(path);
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
  const primaryTopScore =
    ranked.length > 0
      ? Math.max(...ranked.map((candidate) => candidate.baseScore + candidate.symbolScore))
      : 0;

  // 1-hop 扩展只沿主命中的直接 import 边补一层相邻文件，不递归、不扩大候选集。
  const expansionByFile = new Map<string, ExpandedSymbol[]>();
  const seeds = collectExpansionSeeds(ranked, hitsByFile);
  for (const expansion of expandOneHopReferences({ data, seeds, terms })) {
    const list = expansionByFile.get(expansion.filePath);
    if (list) {
      list.push(expansion);
    } else {
      expansionByFile.set(expansion.filePath, [expansion]);
    }
  }
  const candidateByPath = new Map(ranked.map((candidate) => [candidate.path, candidate]));
  for (const [path, expansions] of expansionByFile) {
    if (candidateByPath.has(path)) {
      continue;
    }
    const candidate: FileCandidate = {
      path,
      baseScore: 0,
      symbolScore: expansions.reduce((sum, expansion) => sum + expansion.score, 0),
    };
    candidateByPath.set(path, candidate);
    ranked.push(candidate);
  }

  const groups = await mapLimit<FileCandidate, ContextQueryItem[]>(
    ranked,
    READ_CONCURRENCY,
    async (candidate) => {
      const file = data.files.get(candidate.path);
      if (!file) {
        return [];
      }
      const lines = await readSourceLines(
        input.workspacePath,
        candidate.path,
        options.maxFileBytes,
      );
      if (!lines) {
        options.logger.debug(`context-engine: cannot read ${candidate.path} for query snippet`);
        return [];
      }
      return buildItems(
        candidate,
        file,
        lines,
        hitsByFile.get(candidate.path) ?? [],
        expansionByFile.get(candidate.path) ?? [],
        terms,
        primaryTopScore,
      );
    },
  );

  const deduped = new Map<string, ContextQueryItem>();
  for (const group of groups) {
    if (!group) {
      continue;
    }
    for (const item of group) {
      const key = itemKey(item);
      const existing = deduped.get(key);
      if (!existing || existing.score < item.score) {
        deduped.set(key, item);
      }
    }
  }

  const items = [...deduped.values()].sort(compareItems);

  const expansionKeys = new Set<string>();
  for (const expansions of expansionByFile.values()) {
    for (const expansion of expansions) {
      expansionKeys.add(
        `${expansion.filePath}:${expansion.symbol.startLine}:${expansion.symbol.endLine}:${expansion.symbol.name}`,
      );
    }
  }

  // 同一文件内重叠的片段只保留得分更高者（例如 class 片段已覆盖其方法）。
  const primaryItems: ContextQueryItem[] = [];
  const expansionItems: ContextQueryItem[] = [];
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
    if (expansionKeys.has(itemKey(item))) {
      expansionItems.push(item);
    } else {
      primaryItems.push(item);
    }
  }

  // 扩展结果与主结果共享 limit；预留最多一半名额，避免链路被高分主命中全部挤掉。
  const desiredExpansion =
    expansionItems.length > 0
      ? Math.min(expansionItems.length, Math.max(1, Math.floor(limit / 2)))
      : 0;
  const primaryTake = primaryItems.slice(0, Math.max(1, limit - desiredExpansion));
  const expansionTake = expansionItems.slice(
    0,
    Math.max(0, Math.min(desiredExpansion, limit - primaryTake.length)),
  );
  const selected = [...primaryTake, ...expansionTake].sort(compareItems);
  return {
    items: selected,
    total: primaryItems.length + expansionItems.length,
  };
}

function compareItems(left: ContextQueryItem, right: ContextQueryItem): number {
  if (right.score !== left.score) {
    return right.score - left.score;
  }
  if (left.filePath !== right.filePath) {
    return left.filePath < right.filePath ? -1 : 1;
  }
  return left.startLine - right.startLine;
}

function itemKey(item: ContextQueryItem): string {
  return `${item.filePath}:${item.startLine}:${item.endLine}:${item.symbolName ?? ""}`;
}

function collectExpansionSeeds(
  ranked: readonly FileCandidate[],
  hitsByFile: ReadonlyMap<string, readonly SymbolHit[]>,
): ExpansionSeed[] {
  const seeds: ExpansionSeed[] = [];
  for (const candidate of ranked) {
    if (seeds.length >= 4) {
      break;
    }
    const hits = hitsByFile.get(candidate.path);
    if (!hits || hits.length === 0) {
      continue;
    }
    const top = [...hits].sort((left, right) => right.bonus - left.bonus)[0];
    if (!top) {
      continue;
    }
    seeds.push({
      filePath: candidate.path,
      symbol: top.symbol,
      score: candidate.baseScore + candidate.symbolScore,
    });
  }
  return seeds;
}

function scoreFilesByBm25(
  data: IndexData,
  terms: readonly WeightedQueryTerm[],
): Map<string, number> {
  const scores = new Map<string, number>();
  const documentCount = data.fileList.length;
  const averageLength = data.averageDocumentLength > 0 ? data.averageDocumentLength : 1;

  for (const term of terms) {
    const postings = data.invertedIndex.get(term.token);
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
      const contribution = (term.weight * idf * frequency * (K1 + 1)) / denominator;
      scores.set(filePath, (scores.get(filePath) ?? 0) + contribution);
    }
  }
  return scores;
}

/**
 * 文件路径命中：目录/文件名分词与查询词逐项比对。
 * 路径属于结构信号，权重显著高于正文 BM25；整词命中文件名时再叠加一次。
 */
function scoreFilesByPath(
  data: IndexData,
  terms: readonly WeightedQueryTerm[],
  normalizedQuery: string,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const file of data.fileList) {
    const pathTokens = data.pathTokens.get(file.path);
    if (!pathTokens || pathTokens.size === 0) {
      continue;
    }
    let score = 0;
    for (const term of terms) {
      if (pathTokens.has(term.token)) {
        score += term.weight * PATH_TERM_BOOST;
      }
    }
    if (normalizedQuery.length >= 4 && pathTokens.has(normalizedQuery)) {
      score += PATH_EXACT_BONUS;
    }
    if (score > 0) {
      scores.set(file.path, score);
    }
  }
  return scores;
}

function collectSymbolHits(
  data: IndexData,
  terms: readonly WeightedQueryTerm[],
  normalizedQuery: string,
  exactTokens: ReadonlySet<string>,
): Map<string, SymbolHit[]> {
  const bonusById = new Map<string, number>();
  const symbolById = new Map<string, ContextSymbol>();
  const fileById = new Map<string, string>();

  for (const term of terms) {
    const refs = data.symbolTokenIndex.get(term.token);
    if (!refs) {
      continue;
    }
    const bounded = Math.min(refs.length, MAX_SYMBOL_REFS_PER_TOKEN);
    for (let index = 0; index < bounded; index += 1) {
      const ref = refs[index];
      if (!ref) {
        continue;
      }
      bonusById.set(
        ref.symbol.id,
        (bonusById.get(ref.symbol.id) ?? 0) + term.weight * SYMBOL_TERM_BOOST,
      );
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
    if (normalizedQuery.length >= 3 && normalizedName === normalizedQuery) {
      bonus += SYMBOL_EXACT_QUERY_BONUS;
    } else if (exactTokens.has(normalizedName)) {
      bonus += SYMBOL_EXACT_TERM_BONUS;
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
  expansions: readonly ExpandedSymbol[],
  queryTerms: readonly WeightedQueryTerm[],
  primaryTopScore: number,
): ContextQueryItem[] {
  const items: ContextQueryItem[] = [];
  const chosen: SymbolHit[] = [];
  const seen = new Set<string>();

  const pushSymbolItem = (symbol: ContextSymbol, score: number): void => {
    const startLine = Math.max(1, Math.min(symbol.startLine, lines.length));
    const endLine = Math.min(
      Math.max(symbol.endLine, startLine),
      lines.length,
      startLine + MAX_SNIPPET_LINES - 1,
    );
    items.push({
      filePath: candidate.path,
      symbolName: symbol.name,
      kind: symbol.kind,
      startLine,
      endLine,
      signature: symbol.signature,
      snippet: clampSnippet(lines.slice(startLine - 1, endLine).join("\n")),
      score,
    });
  };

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
  for (const hit of chosen) {
    pushSymbolItem(hit.symbol, candidate.baseScore + hit.bonus + (hit.symbol.exported ? 0.4 : 0));
  }
  if (expansions.length > 0) {
    const scoreCeiling =
      primaryTopScore > 0 ? primaryTopScore * EXPANSION_SCORE_RATIO : Number.POSITIVE_INFINITY;
    let added = 0;
    for (const expansion of expansions) {
      if (added >= MAX_EXPANDED_ITEMS_PER_FILE) {
        break;
      }
      if (seen.has(expansion.symbol.id)) {
        continue;
      }
      seen.add(expansion.symbol.id);
      added += 1;
      pushSymbolItem(expansion.symbol, Math.min(expansion.score, scoreCeiling));
    }
  }

  if (items.length === 0) {
    for (const symbol of fallbackSymbols(file)) {
      if (items.length >= MAX_ITEMS_PER_FILE) {
        break;
      }
      pushSymbolItem(symbol, candidate.baseScore + 0.1);
    }
  }

  if (items.length === 0) {
    const window = findTextWindow(lines, queryTerms);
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
  terms: readonly WeightedQueryTerm[],
): { startLine: number; endLine: number } | null {
  const probes = terms.slice(0, 4).map((term) => term.token);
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
