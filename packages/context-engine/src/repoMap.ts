import type {
  ContextEngineLogger,
  ContextSymbol,
  RepoMapInput,
  RepoMapResult,
} from "./contract.js";
import { dirnamePosix, toWorkspaceRelative } from "./paths.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import {
  loadAllFilesForGraph,
  loadAllSymbolsGroupedByFile,
  readGraphAdjacencyForPageRank,
} from "./sqliteQueries.js";

/**
 * 个性化 PageRank RepoMap（V2）：
 * 1. 基于全工作区加权边图（import + AST 调用 + JSX + 类型引用）跑 Personalized PageRank；
 * 2. 以 focus_files 为个性化种子向量；
 * 3. 在 token 预算内输出高重要性文件的紧凑符号骨架与精确行号。
 */

const PAGE_RANK_DAMPING = 0.85;
const PAGE_RANK_ITERATIONS = 24;
const MAX_SYMBOLS_PER_FILE_MAP = 16;
const MAX_METHODS_PER_FILE_MAP = 5;
const MAX_MAP_LINE_CHARS = 160;

export function buildRepoMapFromStore(
  store: ContextSqliteStore,
  input: RepoMapInput,
  _logger: ContextEngineLogger,
): RepoMapResult {
  const fileEntries = loadAllFilesForGraph(store);
  if (fileEntries.length === 0) {
    return { text: "", fileCount: 0, symbolCount: 0 };
  }

  const budgetTokens = Math.max(
    100,
    Math.min(200_000, Math.floor(Number.isFinite(input.budgetTokens) ? input.budgetTokens : 1_500)),
  );
  const pathToIndex = new Map<string, number>();
  for (let i = 0; i < fileEntries.length; i += 1) {
    pathToIndex.set(fileEntries[i]!.path, i);
  }

  const weightedAdj: Array<Array<{ target: number; weight: number }>> = Array.from(
    { length: fileEntries.length },
    () => [],
  );
  for (const edge of readGraphAdjacencyForPageRank(store)) {
    const srcIdx = pathToIndex.get(edge.sourceFile);
    const dstIdx = pathToIndex.get(edge.targetFile);
    if (srcIdx !== undefined && dstIdx !== undefined) {
      weightedAdj[srcIdx]!.push({ target: dstIdx, weight: edge.weight });
    }
  }

  const filePaths = fileEntries.map((f) => f.path);
  const personalization = buildPersonalization(filePaths, pathToIndex, input);
  const ranks = weightedPageRank(fileEntries.length, weightedAdj, personalization);
  const symbolsByFile = loadAllSymbolsGroupedByFile(store);

  const order = Array.from({ length: fileEntries.length }, (_, i) => i);
  order.sort((left, right) => {
    const delta = (ranks[right] ?? 0) - (ranks[left] ?? 0);
    if (delta !== 0) return delta;
    const lp = fileEntries[left]?.path ?? "";
    const rp = fileEntries[right]?.path ?? "";
    return lp < rp ? -1 : lp > rp ? 1 : 0;
  });

  const budgetChars = budgetTokens * 4;
  const chunks: string[] = [];
  let usedChars = 0;
  let fileCount = 0;
  let symbolCount = 0;

  for (const idx of order) {
    const filePath = fileEntries[idx]?.path;
    if (!filePath) continue;
    const symbols = selectMapSymbols(symbolsByFile.get(filePath) ?? []);
    if (symbols.length === 0) continue;

    let block = `${filePath}\n`;
    let blockSymbols = 0;
    for (const symbol of symbols) {
      const line = `  ${formatSymbolLine(symbol)}\n`;
      if (usedChars + block.length + line.length > budgetChars) break;
      block += line;
      blockSymbols += 1;
    }
    if (blockSymbols === 0) continue;
    if (usedChars + block.length > budgetChars) break;

    chunks.push(block);
    usedChars += block.length;
    fileCount += 1;
    symbolCount += blockSymbols;
    if (usedChars >= budgetChars - 24) break;
  }

  return {
    text: chunks.join(""),
    fileCount,
    symbolCount,
  };
}

function symbolRankTier(symbol: ContextSymbol): number {
  const base = symbol.containerName
    ? 4
    : symbol.kind === "class" ||
        symbol.kind === "interface" ||
        symbol.kind === "type" ||
        symbol.kind === "enum"
      ? 0
      : symbol.kind === "function"
        ? 1
        : symbol.kind === "variable"
          ? 3
          : 2;
  return base + (symbol.exported ? 0 : 10);
}

function selectMapSymbols(rawSymbols: readonly ContextSymbol[]): ContextSymbol[] {
  const candidates = rawSymbols.filter(
    (s) => s.kind !== "import" && s.kind !== "export",
  );
  if (candidates.length === 0) return [];
  const topLevel = candidates
    .filter((s) => !s.containerName)
    .sort((a, b) => symbolRankTier(a) - symbolRankTier(b) || a.startLine - b.startLine);
  const methods = candidates
    .filter((s) => Boolean(s.containerName))
    .sort((a, b) => a.startLine - b.startLine);
  const prioritized = [...topLevel, ...methods.slice(0, MAX_METHODS_PER_FILE_MAP)];
  return prioritized
    .slice(0, MAX_SYMBOLS_PER_FILE_MAP)
    .sort((a, b) => a.startLine - b.startLine);
}

function formatSymbolLine(symbol: ContextSymbol): string {
  const range = `${symbol.startLine}-${symbol.endLine}`;
  const signature =
    symbol.signature.length > MAX_MAP_LINE_CHARS - range.length - 4
      ? `${symbol.signature.slice(0, MAX_MAP_LINE_CHARS - range.length - 7)}...`
      : symbol.signature;
  return `${signature} (${range})`;
}

function buildPersonalization(
  filePaths: readonly string[],
  pathToIndex: ReadonlyMap<string, number>,
  input: RepoMapInput,
): Float64Array {
  const size = filePaths.length;
  const weights = new Float64Array(size);
  const focusDirectories = new Set<string>();
  const focusRelatives: string[] = [];

  for (const focusFile of input.focusFiles ?? []) {
    const rel = toWorkspaceRelative(input.workspacePath, focusFile);
    if (!rel) continue;
    focusRelatives.push(rel);
    const idx = pathToIndex.get(rel);
    if (idx !== undefined) weights[idx] = 8;
    const dir = dirnamePosix(rel);
    if (dir && dir !== ".") focusDirectories.add(dir);
  }

  if (focusRelatives.length > 0) {
    for (let i = 0; i < size; i += 1) {
      if ((weights[i] ?? 0) > 0) continue;
      if (focusDirectories.has(dirnamePosix(filePaths[i]!))) {
        weights[i] = 2.5;
      } else {
        weights[i] = 0.25;
      }
    }
  }

  let total = 0;
  for (const w of weights) total += w;
  if (total <= 0) {
    weights.fill(1);
    total = size;
  }
  for (let i = 0; i < size; i += 1) {
    weights[i] = (weights[i] ?? 0) / total;
  }
  return weights;
}

function weightedPageRank(
  size: number,
  adjacency: readonly (readonly { target: number; weight: number }[])[],
  personalization: Float64Array,
): Float64Array {
  let rank = new Float64Array(size);
  for (let i = 0; i < size; i += 1) rank[i] = personalization[i] ?? 0;
  let next = new Float64Array(size);
  const outWeightSums = adjacency.map((edges) => edges.reduce((acc, e) => acc + e.weight, 0));

  for (let iter = 0; iter < PAGE_RANK_ITERATIONS; iter += 1) {
    next.fill(0);
    let dangling = 0;
    for (let i = 0; i < size; i += 1) {
      const weightSum = outWeightSums[i] ?? 0;
      const value = rank[i] ?? 0;
      if (weightSum <= 0) {
        dangling += value;
        continue;
      }
      for (const edge of adjacency[i] ?? []) {
        next[edge.target] = (next[edge.target] ?? 0) + (value * edge.weight) / weightSum;
      }
    }

    let delta = 0;
    for (let i = 0; i < size; i += 1) {
      const base = personalization[i] ?? 0;
      const value =
        (1 - PAGE_RANK_DAMPING) * base + PAGE_RANK_DAMPING * ((next[i] ?? 0) + dangling * base);
      delta += Math.abs(value - (rank[i] ?? 0));
      next[i] = value;
    }

    const tmp = rank;
    rank = next;
    next = tmp;
    if (delta < 1e-6) break;
  }

  return rank;
}
