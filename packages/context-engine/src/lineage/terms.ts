import {
  normalizeIdentifier,
  countSourceTokens,
  tokenizeIdentifier,
  type TermFrequency,
} from "../tokenizer.js";

/**
 * Lineage 文档词表：ASCII 标识符沿用全局 tokenizer，中文提交说明补 CJK bigram。
 * 只在 context-engine 内部用于历史提交检索；查询侧用同一套 bigram 规则。
 */
export const MAX_LINEAGE_TERMS = 64;
const MAX_CJK_BIGRAMS = 48;

const CJK_RUN_PATTERN = /[\u3400-\u9fff]{2,}/gu;

/** 长中文串切成相邻 bigram；短串（<=4）额外保留整体，避免两字词只能靠 bigram 命中。 */
export function extractCjkBigrams(text: string): string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0];
    if (!run) continue;
    if (run.length <= 4) {
      tokens.add(run);
      // 短词本身也占一个名额，不能再多插入一个 bigram 才检查上限。
      if (tokens.size >= MAX_CJK_BIGRAMS) return [...tokens];
    }
    for (let index = 0; index + 1 < run.length; index += 1) {
      tokens.add(run.slice(index, index + 2));
      if (tokens.size >= MAX_CJK_BIGRAMS) {
        return [...tokens];
      }
    }
  }
  return [...tokens];
}

/**
 * 生成提交文档的有界词表。
 * 符号名 token 优先保留（查询最常命中的结构信号），再按词频补齐 ASCII/CJK 词。
 */
export function buildLineageTerms(
  text: string,
  symbols: readonly string[],
): {
  terms: TermFrequency[];
  length: number;
} {
  const stats = countSourceTokens(text, MAX_LINEAGE_TERMS * 32, 200_000);

  const symbolTokens = new Set<string>();
  for (const symbol of symbols) {
    const normalized = normalizeIdentifier(symbol);
    if (normalized.length >= 2) {
      symbolTokens.add(normalized);
    }
    for (const token of tokenizeIdentifier(symbol)) {
      symbolTokens.add(token);
    }
  }

  const counts = new Map<string, number>(stats.counts);
  for (const token of extractCjkBigrams(text)) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }

  const selected = new Map<string, number>();
  for (const token of symbolTokens) {
    if (selected.size >= MAX_LINEAGE_TERMS) break;
    selected.set(token, counts.get(token) ?? 1);
  }

  const rest = [...counts.entries()]
    .filter(([token]) => !selected.has(token))
    .sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1];
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
    });
  for (const [token, count] of rest) {
    if (selected.size >= MAX_LINEAGE_TERMS) break;
    selected.set(token, count);
  }

  let length = 0;
  for (const count of counts.values()) {
    length += count;
  }
  return {
    terms: [...selected.entries()].map(([token, count]) => ({ token, count })),
    length,
  };
}
