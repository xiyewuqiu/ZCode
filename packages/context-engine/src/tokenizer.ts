/**
 * 标识符感知的分词：
 * - 先按非标识符字符切分；
 * - 再拆 camelCase / PascalCase / snake_case / kebab-case；
 * - 统一小写并过滤英文停用词。
 *
 * 查询和索引共用同一套规则，保证 `getUser`、`get_user`、`GET_USER`
 * 在 BM25 与符号名匹配里落到同一组 token。
 */

export interface TermFrequency {
  token: string;
  count: number;
}

export interface SourceTokenStats {
  counts: Map<string, number>;
  /** 文档长度：参与统计的 token 总数（含重复）。 */
  total: number;
}

const IDENTIFIER_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*|\d+/g;

/** 上限用于防止单个超大文件把内存与倒排索引撑爆。 */
export const MAX_TERMS_PER_FILE = 48;
export const MAX_SYMBOL_TERMS_PER_FILE = 24;
const MAX_UNIQUE_TERMS_PER_FILE = 4096;
const MAX_TOKENS_PER_FILE = 200_000;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "may",
  "might",
  "must",
  "not",
  "of",
  "on",
  "or",
  "our",
  "should",
  "than",
  "that",
  "the",
  "their",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "why",
  "will",
  "with",
  "would",
]);

function splitIdentifierWords(raw: string): string[] {
  const words: string[] = [];
  for (const segment of raw.split(/[_$]+/)) {
    if (!segment) {
      continue;
    }
    const pieces = segment.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    for (const piece of pieces) {
      if (!piece || /^\d+$/.test(piece)) {
        continue;
      }
      const lower = piece.toLowerCase();
      if (lower.length < 2 || STOP_WORDS.has(lower)) {
        continue;
      }
      words.push(lower);
    }
  }
  return words;
}

/** 供符号名索引使用：只返回拆出的子词。 */
export function tokenizeIdentifier(name: string): string[] {
  return splitIdentifierWords(name);
}

/** 符号精确匹配用的归一化形式：去掉分隔符并小写。 */
export function normalizeIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isQueryStopWord(token: string): boolean {
  return STOP_WORDS.has(token);
}

/**
 * 路径分段 token：按目录分隔符切开，去掉扩展名后复用标识符拆分规则。
 * `prompt-enhancer/promptEnhancerService.ts` 会产出
 * `prompt` / `enhancer` / `promptenhancerservice` 等查询可命中的路径词。
 */
const PATH_NOISE = new Set([
  "app",
  "apps",
  "build",
  "cjs",
  "common",
  "dist",
  "index",
  "js",
  "json",
  "jsx",
  "lib",
  "mjs",
  "main",
  "md",
  "node_modules",
  "out",
  "packages",
  "py",
  "rs",
  "src",
  "test",
  "tests",
  "ts",
  "tsx",
  "types",
  "utils",
]);

export function tokenizePathSegments(value: string): string[] {
  const tokens = new Set<string>();
  for (const rawSegment of value.split(/[\\/]+/u)) {
    const segment = rawSegment.trim();
    if (!segment) {
      continue;
    }
    const extension = extensionOfSegment(segment);
    const stem = extension ? segment.slice(0, segment.length - extension.length) : segment;
    const normalized = normalizeIdentifier(stem);
    if (normalized.length >= 3 && !PATH_NOISE.has(normalized)) {
      tokens.add(normalized);
    }
    for (const word of tokenizeIdentifier(stem)) {
      if (word.length >= 2 && !PATH_NOISE.has(word)) {
        tokens.add(word);
      }
    }
  }
  return [...tokens];
}

/** 只把末尾的点扩展名当扩展名，目录名里的点保留。 */
function extensionOfSegment(segment: string): string {
  const dot = segment.lastIndexOf(".");
  if (dot <= 0 || dot === segment.length - 1) {
    return "";
  }
  return segment.slice(dot);
}

/** 查询分词：返回去重后的 token 列表。 */
export function tokenizeQuery(query: string): string[] {
  const tokens = new Set<string>();
  for (const match of query.matchAll(IDENTIFIER_PATTERN)) {
    const raw = match[0];
    if (raw === undefined) {
      continue;
    }
    const lower = raw.toLowerCase();
    if (lower.length >= 2 && !STOP_WORDS.has(lower)) {
      tokens.add(lower);
    }
    for (const word of splitIdentifierWords(raw)) {
      tokens.add(word);
    }
  }
  if (tokens.size === 0) {
    // 纯停用词查询没有 token 时，用整体归一化形式兜底匹配符号名。
    const normalized = normalizeIdentifier(query);
    if (normalized.length >= 2) {
      tokens.add(normalized);
    }
  }
  return [...tokens];
}

/**
 * 统计单文件 token 词频。
 * 同一标识符拆出的多个子词各计一次，并额外保留完整的复合形式，
 * 让 `refreshToken` 这类查询既能命中 `refresh` / `token`，也能命中整体标识符。
 */
export function countSourceTokens(
  text: string,
  maxUnique: number = MAX_UNIQUE_TERMS_PER_FILE,
  maxTotal: number = MAX_TOKENS_PER_FILE,
): SourceTokenStats {
  const counts = new Map<string, number>();
  let total = 0;

  for (const match of text.matchAll(IDENTIFIER_PATTERN)) {
    const raw = match[0];
    if (raw === undefined) {
      continue;
    }
    const unique = new Set<string>();
    const lower = raw.toLowerCase();
    if (lower.length >= 2 && !STOP_WORDS.has(lower)) {
      unique.add(lower);
    }
    for (const word of splitIdentifierWords(raw)) {
      unique.add(word);
    }

    for (const token of unique) {
      const current = counts.get(token);
      if (current === undefined) {
        if (counts.size >= maxUnique) {
          continue;
        }
        counts.set(token, 1);
      } else {
        counts.set(token, current + 1);
      }
      total += 1;
      if (total >= maxTotal) {
        return { counts, total };
      }
    }
  }

  return { counts, total };
}

/**
 * 从完整词频里挑选要进入倒排索引/缓存的轻量词表：
 * 先保留符号名 token（查询最常命中的信号），再按词频补齐。
 */
export function selectFileTerms(
  counts: ReadonlyMap<string, number>,
  symbolTokens: ReadonlySet<string>,
): TermFrequency[] {
  const selected = new Map<string, number>();

  for (const token of symbolTokens) {
    if (selected.size >= MAX_SYMBOL_TERMS_PER_FILE) {
      break;
    }
    selected.set(token, counts.get(token) ?? 1);
  }

  const rest = [...counts.entries()]
    .filter(([token]) => !selected.has(token))
    .sort((left, right) => {
      if (right[1] !== left[1]) {
        return right[1] - left[1];
      }
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
    });

  for (const [token, count] of rest) {
    if (selected.size >= MAX_TERMS_PER_FILE) {
      break;
    }
    selected.set(token, count);
  }

  return [...selected.entries()].map(([token, count]) => ({ token, count }));
}
