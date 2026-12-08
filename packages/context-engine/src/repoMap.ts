import type { ContextEngineLogger, ContextSymbol, RepoMapInput, RepoMapResult } from "./contract.js";
import type { IndexData, IndexedFile } from "./indexData.js";
import { dirnamePosix, toWorkspaceRelative } from "./paths.js";

const PAGE_RANK_DAMPING = 0.85;
const PAGE_RANK_ITERATIONS = 24;
const MAX_SYMBOLS_PER_FILE_MAP = 14;
const MAX_METHODS_PER_FILE_MAP = 4;
const MAX_MAP_LINE_CHARS = 160;

/**
 * RepoMap：
 * 1. 使用索引构建时解析好的 import 边；
 * 2. 以 focus 文件为 personalization 跑 PageRank；
 * 3. 按排名输出一行式符号签名，直到 token 预算（chars/4）用完。
 */
export function buildRepoMap(
  data: IndexData,
  input: RepoMapInput,
  _logger: ContextEngineLogger,
): RepoMapResult {
  const fileList = data.fileList;
  if (fileList.length === 0) {
    return { text: "", fileCount: 0, symbolCount: 0 };
  }
  const budgetTokens = Math.max(
    100,
    Math.min(200_000, Math.floor(Number.isFinite(input.budgetTokens) ? input.budgetTokens : 1_000)),
  );

  const pathToIndex = new Map<string, number>();
  for (let index = 0; index < fileList.length; index += 1) {
    const file = fileList[index];
    if (!file) {
      continue;
    }
    pathToIndex.set(file.path, index);
  }

  // import 边在索引构建时已解析；这里只做文件路径到 PageRank 下标的映射。
  const edges: number[][] = Array.from({ length: fileList.length }, () => []);
  for (let index = 0; index < fileList.length; index += 1) {
    const file = fileList[index];
    const targets = new Set<number>();
    if (file) {
      for (const resolved of data.importTargets.get(file.path) ?? []) {
        const targetIndex = pathToIndex.get(resolved);
        if (targetIndex !== undefined) {
          targets.add(targetIndex);
        }
      }
    }
    edges[index] = [...targets];
  }

  const personalization = buildPersonalization(fileList, pathToIndex, input);
  const ranks = pageRank(fileList.length, edges, personalization);
  const order = Array.from({ length: fileList.length }, (_, index) => index);
  order.sort((left, right) => {
    const delta = (ranks[right] ?? 0) - (ranks[left] ?? 0);
    if (delta !== 0) {
      return delta;
    }
    const leftPath = fileList[left]?.path ?? "";
    const rightPath = fileList[right]?.path ?? "";
    return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0;
  });

  const budgetChars = budgetTokens * 4;
  const chunks: string[] = [];
  let usedChars = 0;
  let fileCount = 0;
  let symbolCount = 0;

  for (const index of order) {
    const file = fileList[index];
    if (!file) {
      continue;
    }
    const symbols = selectMapSymbols(file);
    if (symbols.length === 0) {
      continue;
    }
    let block = `${file.path}\n`;
    let blockSymbols = 0;
    for (const symbol of symbols) {
      const line = `  ${formatSymbolLine(symbol)}\n`;
      if (usedChars + block.length + line.length > budgetChars) {
        break;
      }
      block += line;
      blockSymbols += 1;
    }
    if (blockSymbols === 0) {
      continue;
    }
    if (usedChars + block.length > budgetChars) {
      break;
    }
    chunks.push(block);
    usedChars += block.length;
    fileCount += 1;
    symbolCount += blockSymbols;
  }

  return { text: chunks.join("").trimEnd(), fileCount, symbolCount };
}

function selectMapSymbols(file: IndexedFile): ContextSymbol[] {
  const topLevel: ContextSymbol[] = [];
  const methods: ContextSymbol[] = [];
  for (const symbol of file.symbols) {
    if (symbol.kind === "import" || symbol.kind === "export") {
      continue;
    }
    if (symbol.containerName) {
      methods.push(symbol);
    } else {
      topLevel.push(symbol);
    }
  }
  const ordered = [
    ...topLevel.filter((symbol) => symbol.exported),
    ...topLevel.filter((symbol) => !symbol.exported),
  ];
  return [...ordered, ...methods.slice(0, MAX_METHODS_PER_FILE_MAP)].slice(
    0,
    MAX_SYMBOLS_PER_FILE_MAP,
  );
}

function formatSymbolLine(symbol: ContextSymbol): string {
  const signature = symbol.signature.length > 0 ? symbol.signature : symbol.name;
  const line = symbol.containerName ? `${symbol.containerName}.${signature}` : signature;
  if (line.length <= MAX_MAP_LINE_CHARS) {
    return line;
  }
  return `${line.slice(0, MAX_MAP_LINE_CHARS - 3)}...`;
}

function buildPersonalization(
  fileList: readonly IndexedFile[],
  pathToIndex: ReadonlyMap<string, number>,
  input: RepoMapInput,
): Float64Array {
  const size = fileList.length;
  const weights = new Float64Array(size).fill(1);
  const focusFiles = new Set<number>();
  const focusDirectories = new Set<string>();

  for (const raw of input.focusFiles ?? []) {
    const relativePath = toWorkspaceRelative(input.workspacePath, raw);
    if (!relativePath) {
      continue;
    }
    const index = pathToIndex.get(relativePath);
    if (index !== undefined) {
      focusFiles.add(index);
      weights[index] = 6;
    }
    focusDirectories.add(dirnamePosix(relativePath));
  }

  if (focusFiles.size > 0 || focusDirectories.size > 0) {
    for (let index = 0; index < size; index += 1) {
      if (focusFiles.has(index)) {
        continue;
      }
      const file = fileList[index];
      if (file && focusDirectories.has(dirnamePosix(file.path))) {
        weights[index] = 2;
      }
    }
  }

  let total = 0;
  for (const weight of weights) {
    total += weight;
  }
  if (total <= 0) {
    weights.fill(1);
    total = size;
  }
  for (let index = 0; index < size; index += 1) {
    weights[index] = (weights[index] ?? 0) / total;
  }
  return weights;
}

function pageRank(
  size: number,
  edges: readonly (readonly number[])[],
  personalization: Float64Array,
): Float64Array {
  let rank = new Float64Array(size);
  for (let index = 0; index < size; index += 1) {
    rank[index] = personalization[index] ?? 0;
  }
  let next = new Float64Array(size);
  const outDegree = edges.map((targets) => targets.length);

  for (let iteration = 0; iteration < PAGE_RANK_ITERATIONS; iteration += 1) {
    next.fill(0);
    let dangling = 0;
    for (let index = 0; index < size; index += 1) {
      const degree = outDegree[index] ?? 0;
      const value = rank[index] ?? 0;
      if (degree === 0) {
        dangling += value;
        continue;
      }
      const share = value / degree;
      for (const target of edges[index] ?? []) {
        next[target] = (next[target] ?? 0) + share;
      }
    }

    let delta = 0;
    for (let index = 0; index < size; index += 1) {
      const base = personalization[index] ?? 0;
      const value =
        (1 - PAGE_RANK_DAMPING) * base +
        PAGE_RANK_DAMPING * ((next[index] ?? 0) + dangling * base);
      delta += Math.abs(value - (rank[index] ?? 0));
      next[index] = value;
    }

    const swap = rank;
    rank = next;
    next = swap;
    if (delta < 1e-6) {
      break;
    }
  }
  return rank;
}

