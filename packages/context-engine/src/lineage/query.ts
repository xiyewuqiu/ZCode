import type {
  ContextLineageCommitMatch,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
} from "../contract.js";
import { expandQuery } from "../queryExpansion.js";
import type { StoredLineageCommit } from "./types.js";
import { extractCjkBigrams } from "./terms.js";

const K1 = 1.2;
const B = 0.75;
const MAX_QUERY_TERMS = 24;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const SUBJECT_PHRASE_BONUS = 8;
const FILE_PHRASE_BONUS = 6;
const SHA_BONUS = 40;
const CJK_QUERY_WEIGHT = 1.2;

interface WeightedTerm {
  token: string;
  weight: number;
}

/**
 * 历史提交的本地词法检索：只读缓存中的 terms，不读 diff、不调用模型。
 * 排序以 BM25 为主，叠加提交说明/文件路径短语命中与时间新鲜度。
 */
export function queryLineageIndex(
  commits: readonly StoredLineageCommit[],
  input: ContextLineageQueryInput,
): ContextLineageQueryResult {
  const terms = collectQueryTerms(input.query);
  if (terms.length === 0 || commits.length === 0) {
    return { items: [], total: 0, indexedCommits: commits.length };
  }

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(input.limit ?? DEFAULT_LIMIT)));
  const queryPhrase = input.query.trim().toLowerCase();
  const normalizedQuery = queryPhrase.replace(/[^a-z0-9]/gu, "");
  const scores = new Map<number, number>();

  let averageLength = 0;
  for (const commit of commits) {
    averageLength += Math.max(1, commit.length);
  }
  averageLength = averageLength / commits.length;

  // 提交窗口有界（<=200），一次扫描建 DF，避免打分时逐词重复遍历。
  const termSets = commits.map((commit) => new Set(commit.terms.map((term) => term.token)));
  const documentFrequency = new Map<string, number>();
  for (const term of terms) {
    let count = 0;
    for (const set of termSets) {
      if (set.has(term.token)) count += 1;
    }
    documentFrequency.set(term.token, count);
  }

  for (let index = 0; index < commits.length; index += 1) {
    const commit = commits[index];
    if (!commit) continue;
    let score = 0;
    const counts = new Map<string, number>();
    for (const term of commit.terms) {
      counts.set(term.token, (counts.get(term.token) ?? 0) + term.count);
    }

    for (const term of terms) {
      const frequency = counts.get(term.token);
      if (!frequency) continue;
      const df = documentFrequency.get(term.token) ?? 0;
      const idf = Math.log(1 + (commits.length - df + 0.5) / (df + 0.5));
      const denominator =
        frequency + K1 * (1 - B + (B * Math.max(1, commit.length)) / averageLength);
      if (denominator <= 0) continue;
      score += (term.weight * idf * frequency * (K1 + 1)) / denominator;
    }

    if (score <= 0) continue;

    // 结构化短语命中高于普通词：提交说明/文件路径是用户最常直接粘贴的线索。
    if (queryPhrase.length >= 4 && commit.subject.toLowerCase().includes(queryPhrase)) {
      score += SUBJECT_PHRASE_BONUS;
    }
    if (
      queryPhrase.length >= 4 &&
      commit.files.some((file) => file.toLowerCase().includes(queryPhrase))
    ) {
      score += FILE_PHRASE_BONUS;
    }
    if (normalizedQuery.length >= 6 && commit.sha.startsWith(normalizedQuery)) {
      score += SHA_BONUS;
    }
    // 同分时偏向最近提交：架构演进通常以最新决策为准（量级远小于 BM25，仅作 tiebreak）。
    score += commit.authoredAt / 10_000_000_000_000;
    scores.set(index, score);
  }

  const ranked = [...scores.entries()]
    .sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1];
      const leftCommit = commits[left[0]];
      const rightCommit = commits[right[0]];
      return (rightCommit?.authoredAt ?? 0) - (leftCommit?.authoredAt ?? 0);
    })
    .slice(0, limit);

  const items: ContextLineageCommitMatch[] = [];
  for (const [index, score] of ranked) {
    const commit = commits[index];
    if (!commit) continue;
    items.push({
      sha: commit.sha,
      shortSha: commit.shortSha,
      author: commit.author,
      authoredAt: commit.authoredAt,
      subject: commit.subject,
      intent: commit.intent,
      summary: commit.summary,
      modules: commit.modules,
      files: commit.files,
      symbols: commit.symbols,
      edgeCases: commit.edgeCases,
      enriched: commit.enriched,
      score: Math.round(score * 1000) / 1000,
    });
  }

  return { items, total: scores.size, indexedCommits: commits.length };
}

function collectQueryTerms(query: string): WeightedTerm[] {
  const weights = new Map<string, number>();
  for (const term of expandQuery(query).terms) {
    weights.set(term.token, term.weight);
  }
  for (const token of extractCjkBigrams(query)) {
    if (!weights.has(token)) {
      weights.set(token, CJK_QUERY_WEIGHT);
    }
  }
  return [...weights.entries()]
    .map(([token, weight]) => ({ token, weight }))
    .sort((left, right) => {
      if (right.weight !== left.weight) return right.weight - left.weight;
      return left.token < right.token ? -1 : 1;
    })
    .slice(0, MAX_QUERY_TERMS);
}
