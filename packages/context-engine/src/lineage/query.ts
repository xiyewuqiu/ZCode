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
  const queryPhrase = input.query.trim().toLowerCase();
  if (!queryPhrase || commits.length === 0) {
    return { items: [], total: 0, indexedCommits: commits.length };
  }

  const terms = collectQueryTerms(input.query);
  const requested = Math.floor(input.limit ?? DEFAULT_LIMIT);
  const limit = Number.isNaN(requested) ? DEFAULT_LIMIT : Math.min(MAX_LIMIT, Math.max(1, requested));
  const shaPrefix = /^[0-9a-f]{6,64}$/u.test(queryPhrase);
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

    // SHA 不进词表，文件名和标题词也可能被限额裁掉；直接命中不能先被 BM25 零分过滤。
    if (shaPrefix && commit.sha.startsWith(queryPhrase)) score += SHA_BONUS;
    if (queryPhrase.length >= 4 && commit.subject.toLowerCase().includes(queryPhrase)) {
      score += SUBJECT_PHRASE_BONUS;
    }
    if (
      queryPhrase.length >= 4 &&
      commit.files.some((file) => file.toLowerCase().includes(queryPhrase))
    ) {
      score += FILE_PHRASE_BONUS;
    }
    if (score <= 0) continue;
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
      // 直接调用引擎时也不能把可变数组借给调用者，否则下一轮会把查询侧修改写回 SQLite。
      modules: commit.modules.slice(0, 8),
      files: commit.files.slice(0, 8),
      symbols: commit.symbols.slice(0, 8),
      edgeCases: commit.edgeCases.slice(0, 3),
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
