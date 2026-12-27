import type { TermFrequency } from "../tokenizer.js";

/**
 * 持久化的单条历史提交摘要。
 *
 * `body` / `excerpt` 只用于可选的模型增强，不进入查询 DTO；
 * `terms` 是本地词法检索的倒排词表，缓存后无需每次查询重新分词。
 */
export interface StoredLineageCommit {
  sha: string;
  shortSha: string;
  author: string;
  /** 提交时间（Unix 毫秒）。 */
  authoredAt: number;
  subject: string;
  body: string;
  intent: string;
  summary: string;
  modules: string[];
  files: string[];
  /** files 只留 8 个关键文件；共变过滤必须按原提交规模判断。旧缓存可能缺失。 */
  fileCount?: number;
  symbols: string[];
  edgeCases: string[];
  /** 有界 diff 摘要，供可选模型增强使用。 */
  excerpt: string;
  terms: TermFrequency[];
  length: number;
  enriched: boolean;
}

export interface LineageCacheDocument {
  generatedAt: number;
  /** 已判定为噪声（lockfile/构建产物/纯格式化）的提交 SHA，避免重复 git show。 */
  skipped: string[];
  commits: StoredLineageCommit[];
}
