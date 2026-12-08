import type { ContextSymbol } from "./contract.js";
import type { IndexData, IndexedFile } from "./indexData.js";
import { normalizeIdentifier, tokenizeIdentifier } from "./tokenizer.js";
import type { WeightedQueryTerm } from "./queryExpansion.js";

/**
 * 有界 1-hop 引用扩展：只沿直接 import / 被 import 的相邻文件走一层，
 * 不做递归图遍历。用于把 `UI -> IPC channel -> Service` 这类跨包链路
 * 在同一批结果里补齐，而不是只返回孤立的单个符号。
 */

export interface ExpansionSeed {
  filePath: string;
  symbol: ContextSymbol;
  score: number;
}

export interface ExpandedSymbol {
  filePath: string;
  symbol: ContextSymbol;
  score: number;
}

const MAX_EXPANSION_SEEDS = 4;
const MAX_NEIGHBOR_FILES_PER_SEED = 10;
const MAX_EXPANSION_ITEMS = 8;
const MAX_SYMBOLS_PER_NEIGHBOR = 1;
const SYMBOL_MATCH_WEIGHT = 2.5;
const SEED_SCORE_FACTOR = 0.35;

export function expandOneHopReferences(input: {
  data: IndexData;
  seeds: readonly ExpansionSeed[];
  terms: readonly WeightedQueryTerm[];
}): ExpandedSymbol[] {
  const { data, seeds, terms } = input;
  if (seeds.length === 0) {
    return [];
  }
  const termWeights = new Map(terms.map((term) => [term.token, term.weight]));
  const seedFiles = new Set(seeds.map((seed) => seed.filePath));
  const seenSymbols = new Set(seeds.map((seed) => seed.symbol.id));
  const results: ExpandedSymbol[] = [];

  for (const seed of seeds.slice(0, MAX_EXPANSION_SEEDS)) {
    if (results.length >= MAX_EXPANSION_ITEMS) {
      break;
    }
    const neighbors = new Set<string>();
    for (const target of data.importTargets.get(seed.filePath) ?? []) {
      neighbors.add(target);
    }
    for (const importer of data.importersByFile.get(seed.filePath) ?? []) {
      neighbors.add(importer);
    }

    let visited = 0;
    for (const neighborPath of [...neighbors].sort()) {
      if (results.length >= MAX_EXPANSION_ITEMS || visited >= MAX_NEIGHBOR_FILES_PER_SEED) {
        break;
      }
      // 主命中文件已经由正常检索覆盖，扩展只补充相邻文件。
      if (seedFiles.has(neighborPath)) {
        continue;
      }
      const file = data.files.get(neighborPath);
      if (!file) {
        continue;
      }
      visited += 1;
      for (const candidate of rankNeighborSymbols(file, seed.symbol, termWeights).slice(
        0,
        MAX_SYMBOLS_PER_NEIGHBOR,
      )) {
        if (seenSymbols.has(candidate.symbol.id)) {
          continue;
        }
        seenSymbols.add(candidate.symbol.id);
        results.push({
          filePath: neighborPath,
          symbol: candidate.symbol,
          score: seed.score * SEED_SCORE_FACTOR + candidate.match,
        });
      }
    }
  }

  return results;
}

function rankNeighborSymbols(
  file: IndexedFile,
  seedSymbol: ContextSymbol,
  termWeights: ReadonlyMap<string, number>,
): Array<{ symbol: ContextSymbol; match: number }> {
  const seedTokens = new Set(tokenizeIdentifier(seedSymbol.name));
  const seedNormalized = normalizeIdentifier(seedSymbol.name);
  const scored: Array<{ symbol: ContextSymbol; match: number }> = [];

  for (const symbol of file.symbols) {
    if (symbol.kind === "import" || symbol.kind === "export" || symbol.containerName) {
      continue;
    }
    let match = 0;
    const nameTokens = tokenizeIdentifier(symbol.name);
    for (const token of nameTokens) {
      const weight = termWeights.get(token);
      if (weight !== undefined) {
        match += weight * SYMBOL_MATCH_WEIGHT;
      }
      if (seedTokens.has(token)) {
        match += 1.5;
      }
    }
    const normalized = normalizeIdentifier(symbol.name);
    if (normalized.length >= 3 && normalized === seedNormalized) {
      match += 6;
    }
    if (symbol.exported) {
      match += 0.6;
    }
    scored.push({ symbol, match });
  }

  scored.sort((left, right) => {
    if (right.match !== left.match) {
      return right.match - left.match;
    }
    return left.symbol.startLine - right.symbol.startLine;
  });

  const matched = scored.filter((candidate) => candidate.match >= 2);
  if (matched.length > 0) {
    return matched;
  }
  // 相邻文件没有词面匹配时，取它的导出入作为该层的入口；仍然只取一个，保持有界。
  const exported = scored.filter((candidate) => candidate.symbol.exported);
  const pool = exported.length > 0 ? exported : scored;
  return pool.slice(0, 1).map((candidate) => ({ ...candidate, match: 0 }));
}
