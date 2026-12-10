/**
 * 中英双语代码与技术文本分词器（V2）。
 *
 * - 切分 camelCase / PascalCase / snake_case / kebab-case / dot-case，同时保留复合原词；
 * - 提取中文连续词串与 CJK bigram，让源码注释、报错提示与中文需求描述无缝命中；
 * - 生成 FTS5 `unicode61` 检索文本、安全 FTS5 MATCH 查询与 Trigram 子串查询。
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

const ASCII_IDENTIFIER_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*|\d+/gu;
const CJK_RUN_PATTERN = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/gu;
const MAX_UNIQUE_TERMS_PER_FILE = 8_192;
const MAX_TOKENS_PER_FILE = 250_000;
const MAX_FTS_TOKENS_PER_CHUNK = 1_200;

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
  for (const segment of raw.split(/[_$-]+/)) {
    if (!segment) continue;
    const pieces = segment.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    for (const piece of pieces) {
      if (!piece || /^\d+$/.test(piece)) continue;
      const lower = piece.toLowerCase();
      if (lower.length < 2 || STOP_WORDS.has(lower)) continue;
      words.push(lower);
    }
  }
  return words;
}

/** 供符号名索引使用：只返回拆出的子词。 */
export function tokenizeIdentifier(name: string): string[] {
  return splitIdentifierWords(name);
}

/** 符号精确匹配用的归一化形式：去掉分隔符并小写，保留 CJK。 */
export function normalizeIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/gu, "");
}

export function isQueryStopWord(token: string): boolean {
  return STOP_WORDS.has(token);
}

/** 提取中文/日韩文本串及 2 字元切分（bigram），保证长中文注释与短词都能精确召回。 */
export function tokenizeCjk(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0];
    if (!run) continue;
    const chars = Array.from(run);
    if (chars.length <= 4) {
      tokens.push(run);
    }
    if (chars.length >= 2) {
      for (let i = 0; i < chars.length - 1 && i < 64; i += 1) {
        tokens.push(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return tokens;
}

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
    if (!segment) continue;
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

function extensionOfSegment(segment: string): string {
  const dot = segment.lastIndexOf(".");
  if (dot <= 0 || dot === segment.length - 1) return "";
  return segment.slice(dot);
}

/** 提取全文本的中英文搜索词序列（保留顺序与必要频次）。 */
export function countSourceTokens(
  source: string,
  maxUnique = MAX_UNIQUE_TERMS_PER_FILE,
  maxTokens = MAX_TOKENS_PER_FILE,
): SourceTokenStats {
  const counts = new Map<string, number>();
  let total = 0;

  const add = (token: string): void => {
    if (total >= maxTokens) return;
    const existing = counts.get(token);
    if (existing === undefined) {
      if (counts.size >= maxUnique) return;
      counts.set(token, 1);
    } else {
      counts.set(token, existing + 1);
    }
    total += 1;
  };

  for (const match of source.matchAll(ASCII_IDENTIFIER_PATTERN)) {
    const raw = match[0];
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower.length >= 2 && !STOP_WORDS.has(lower) && !/^\d+$/.test(lower)) {
      add(lower);
    }
    for (const word of splitIdentifierWords(raw)) {
      add(word);
    }
  }

  for (const cjk of tokenizeCjk(source)) {
    add(cjk);
  }

  return { counts, total };
}

/** 查询分词：去重返回英文字词 + 标识符子词 + CJK 二元词元。 */
export function tokenizeQuery(query: string): string[] {
  const tokens = new Set<string>();
  for (const match of query.matchAll(ASCII_IDENTIFIER_PATTERN)) {
    const raw = match[0];
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower.length >= 2 && !STOP_WORDS.has(lower) && !/^\d+$/.test(lower)) {
      tokens.add(lower);
    }
    for (const word of splitIdentifierWords(raw)) {
      tokens.add(word);
    }
  }
  for (const cjk of tokenizeCjk(query)) {
    tokens.add(cjk);
  }
  return [...tokens];
}

/** 为 SQLite FTS5 `unicode61` 构建切片的可检索文本（标识符拆词 + 路径词 + 中文二元词）。 */
export function buildChunkFtsSearchText(
  content: string,
  filePath: string,
  symbolName?: string,
): string {
  const bag: string[] = [];
  const counts = new Map<string, number>();
  const push = (token: string): void => {
    if (!token || bag.length >= MAX_FTS_TOKENS_PER_CHUNK) return;
    const seen = counts.get(token) ?? 0;
    // 同一切片内同一高频词最多重复 4 次，既保留合理 TF 区分度又不被循环噪声淹没。
    if (seen >= 4) return;
    counts.set(token, seen + 1);
    bag.push(token);
  };

  for (const pathTok of tokenizePathSegments(filePath)) {
    push(pathTok);
  }
  if (symbolName) {
    const norm = normalizeIdentifier(symbolName);
    if (norm.length >= 2) push(norm);
    for (const tok of tokenizeIdentifier(symbolName)) {
      push(tok);
    }
  }
  for (const match of content.matchAll(ASCII_IDENTIFIER_PATTERN)) {
    const raw = match[0];
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower.length >= 2 && !STOP_WORDS.has(lower) && !/^\d+$/.test(lower)) {
      push(lower);
    }
    for (const word of splitIdentifierWords(raw)) {
      push(word);
    }
  }
  for (const cjk of tokenizeCjk(content)) {
    push(cjk);
  }
  return bag.join(" ");
}

/** 安全构造 FTS5 `unicode61` MATCH 查询表达式（转义双引号，OR 组合避免空召回）。 */
export function buildFtsOrMatchQuery(tokens: readonly string[]): string | null {
  const clean: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const escaped = raw.replace(/"/g, "").trim();
    if (escaped.length < 2 || seen.has(escaped)) continue;
    seen.add(escaped);
    // 合法纯字母/数字/CJK 可直接引用或前向匹配；带符号加引号转成严格词段。
    if (/^[A-Za-z0-9_]+$/.test(escaped)) {
      clean.push(`"${escaped}"`);
    } else {
      clean.push(`"${escaped}"`);
    }
    if (clean.length >= 16) break;
  }
  return clean.length > 0 ? clean.join(" OR ") : null;
}

/** 从原始查询提取适合 FTS5 `trigram` 子串检索的高区分度字面量/代码词。 */
export function extractTrigramProbes(query: string): string[] {
  const probes: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    const trimmed = candidate.replace(/"/g, "").trim();
    if (Array.from(trimmed).length < 3 || seen.has(trimmed)) return;
    seen.add(trimmed);
    probes.push(`"${trimmed}"`);
  };

  // 带符号或点/斜杠的字面量（如 error_code、foo/bar.ts、usePrompt）最有区分度。
  for (const m of query.matchAll(/[A-Za-z0-9_./:-]{4,}/gu)) {
    if (m[0]) add(m[0]);
    if (probes.length >= 6) break;
  }
  for (const m of query.matchAll(CJK_RUN_PATTERN)) {
    if (m[0] && Array.from(m[0]).length >= 3) {
      add(m[0].slice(0, 12));
    }
    if (probes.length >= 8) break;
  }
  return probes;
}
