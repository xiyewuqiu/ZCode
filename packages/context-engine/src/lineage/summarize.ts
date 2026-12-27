import type { GitChangedFile, GitCommitDetails, GitCommitMetadata } from "./git.js";
import { buildLineageTerms } from "./terms.js";
import type { StoredLineageCommit } from "./types.js";

/**
 * 确定性提交摘要：不调用模型，只使用 commit 元数据 + numstat + diff hunk。
 * 同一提交在任意机器上的摘要保持一致，保证 Context Lineage 立即可用。
 */

const MAX_KEY_FILES = 8;
const MAX_MODULES = 8;
const MAX_SYMBOLS = 8;
const MAX_EDGE_CASES = 3;
const MAX_SUMMARY_CHARS = 800;
const MAX_INTENT_CHARS = 200;
const MAX_EDGE_CASE_CHARS = 180;
const MAX_EXCERPT_CHARS = 2_000;

const NOISE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".output",
  ".venv",
  "__pycache__",
  "target",
  "vendor",
]);

const NOISE_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "go.sum",
  "poetry.lock",
  "pipfile.lock",
  "composer.lock",
  "gemfile.lock",
  "uv.lock",
  "flake.lock",
  "podfile.lock",
  "packages.lock.json",
  "thumbs.db",
  ".ds_store",
]);

const NOISE_SUFFIXES = [
  ".lock",
  ".min.js",
  ".min.css",
  ".map",
  ".snap",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".mp4",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".wasm",
];

const EDGE_CASE_KEYWORDS =
  /(?:\b(?:fix|fixes|fixed|bug|regression|edge[ -]?case|race|deadlock|null|undefined|timeout|retry|crash|fallback)\b|memory leak|失败|修复|边界|兼容|回退|竞态|空值|报错|异常|超时|重试|泄漏|崩溃)/iu;

const SYMBOL_PATTERNS: readonly RegExp[] = [
  /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gu,
  /\b(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gu,
  /\b(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/gu,
  /\b(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/gu,
  /\b(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/gu,
  /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gu,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/gmu,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/gmu,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/gmu,
  /^\s*(?:pub\s+)?struct\s+([A-Za-z_][\w]*)/gmu,
  /^\s*(?:pub\s+)?(?:trait|enum)\s+([A-Za-z_][\w]*)/gmu,
];

const GENERIC_IDENTIFIERS = new Set([
  "const",
  "function",
  "return",
  "result",
  "value",
  "values",
  "data",
  "error",
  "options",
  "option",
  "item",
  "items",
  "index",
  "line",
  "lines",
  "text",
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "true",
  "false",
  "null",
  "undefined",
  "this",
  "that",
  "import",
  "export",
  "default",
]);

export function isNoisePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => NOISE_DIRS.has(segment))) {
    return true;
  }
  const basename = (segments[segments.length - 1] ?? "").toLowerCase();
  if (NOISE_BASENAMES.has(basename)) {
    return true;
  }
  return NOISE_SUFFIXES.some((suffix) => basename.endsWith(suffix));
}

/**
 * 噪声提交：只改 lockfile/构建产物，或 diff 去掉空白后完全一致（纯格式化）。
 * 否则保留，即使只有文档/注释变更——那也是架构决策的历史证据。
 */
export function isNoiseOnlyCommit(details: GitCommitDetails): boolean {
  if (details.files.length === 0) {
    return true;
  }
  if (details.files.every((file) => isNoisePath(file.path))) {
    return true;
  }
  // 截断的 patch 无法证明整条提交只改了空白，保守地保留为有效历史。
  if (details.patchTruncated) {
    return false;
  }
  return isWhitespaceOnlyPatch(details.patch);
}

function isWhitespaceOnlyPatch(patch: string): boolean {
  // 跨文件排序会把删除旧文件、等内容新增新文件的迁移误判成格式化；行顺序变化也不是噪声。
  // 只在同一 hunk 内按原顺序比较，文件头的 +++/--- 不参与判断。
  let inHunk = false;
  let changed = false;
  let removed = "";
  let added = "";
  for (const line of patch.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ") || line.startsWith("@@")) {
      if (removed !== added) return false;
      removed = "";
      added = "";
      inHunk = line.startsWith("@@");
      continue;
    }
    if (!inHunk || (!line.startsWith("+") && !line.startsWith("-"))) continue;
    const content = stripWhitespace(line.slice(1));
    if (!content) continue;
    changed = true;
    if (line.startsWith("+")) added += `\n${content}`;
    else removed += `\n${content}`;
  }
  return changed && removed === added;
}

function stripWhitespace(value: string): string {
  return value.replace(/\s/gu, "");
}

export function buildStoredCommit(
  metadata: GitCommitMetadata,
  details: GitCommitDetails,
): StoredLineageCommit {
  const evidenceFiles = details.files.filter((file) => !isNoisePath(file.path));
  const files = [...(evidenceFiles.length > 0 ? evidenceFiles : details.files)]
    .sort((left, right) => changedLines(right) - changedLines(left))
    .slice(0, MAX_KEY_FILES)
    .map((file) => file.path);

  const modules = collectModules(files);
  const symbols = collectSymbols(details.patch);
  const edgeCases = collectEdgeCases(metadata.body, metadata.subject, details.patch);
  const intent = clamp(
    metadata.subject || firstLine(metadata.body) || metadata.sha.slice(0, 7),
    MAX_INTENT_CHARS,
  );

  const added = details.files.reduce((sum, file) => sum + file.added, 0);
  const removed = details.files.reduce((sum, file) => sum + file.removed, 0);
  const parts = [
    `变更 ${details.files.length} 个文件 (+${added}/-${removed})`,
    modules.length > 0 ? `模块：${modules.join("、")}` : null,
    files.length > 0 ? `文件：${files.slice(0, 5).join("、")}` : null,
    symbols.length > 0 ? `符号：${symbols.join("、")}` : null,
    edgeCases.length > 0 ? `边界：${edgeCases.join("；")}` : null,
  ].filter((part): part is string => Boolean(part));
  const summary = clamp(parts.join("；"), MAX_SUMMARY_CHARS);

  const termText = [
    metadata.subject,
    metadata.body.slice(0, 2_000),
    intent,
    summary,
    modules.join(" "),
    files.join(" "),
    symbols.join(" "),
    edgeCases.join(" "),
  ].join("\n");
  const { terms, length } = buildLineageTerms(termText, symbols);

  return {
    sha: metadata.sha,
    shortSha: metadata.shortSha,
    author: metadata.author,
    authoredAt: metadata.authoredAt,
    subject: metadata.subject,
    body: metadata.body.slice(0, 2_000),
    intent,
    summary,
    modules,
    files,
    fileCount: details.files.length,
    symbols,
    edgeCases,
    excerpt: details.patch.slice(0, MAX_EXCERPT_CHARS),
    terms,
    length,
    enriched: false,
  };
}

/** 模型增强后只替换语义字段；结构与检索词表同步重算。 */
export function applyEnrichment(
  commit: StoredLineageCommit,
  enrichment: { intent: string; summary: string; edgeCases?: readonly string[] },
): StoredLineageCommit {
  // 外部增强器可能给出空字段或错误类型；没有可用语义时不把确定性结果标成已增强。
  const modelIntent = typeof enrichment.intent === "string" ? clamp(enrichment.intent, MAX_INTENT_CHARS).trim() : "";
  const modelSummary = typeof enrichment.summary === "string" ? clamp(enrichment.summary, MAX_SUMMARY_CHARS).trim() : "";
  if (!modelIntent && !modelSummary) return commit;
  const intent = modelIntent || commit.intent;
  const summary = modelSummary || commit.summary;
  const modelCases = Array.isArray(enrichment.edgeCases)
    ? enrichment.edgeCases.slice(0, MAX_EDGE_CASES)
        .filter((item): item is string => typeof item === "string")
        .map((item) => clamp(item, MAX_EDGE_CASE_CHARS).trim())
        .filter(Boolean)
    : [];
  const edgeCases = modelCases.length ? modelCases : commit.edgeCases;

  const termText = [
    commit.subject,
    commit.body,
    intent,
    summary,
    commit.modules.join(" "),
    commit.files.join(" "),
    commit.symbols.join(" "),
    edgeCases.join(" "),
  ].join("\n");
  const { terms, length } = buildLineageTerms(termText, commit.symbols);

  return {
    ...commit,
    intent,
    summary,
    edgeCases,
    terms,
    length,
    enriched: true,
  };
}

function changedLines(file: GitChangedFile): number {
  return file.added + file.removed;
}

function collectModules(files: readonly string[]): string[] {
  const modules = new Set<string>();
  for (const file of files) {
    const segments = file.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    const last = segments[segments.length - 1] ?? "";
    const lastLooksLikeFile = /\./u.test(last);
    const directorySegments =
      segments.length === 1
        ? lastLooksLikeFile
          ? []
          : segments
        : lastLooksLikeFile
          ? segments.slice(0, -1)
          : segments;
    if (directorySegments.length >= 2) {
      modules.add(`${directorySegments[0]}/${directorySegments[1]}`);
    } else if (directorySegments.length === 1) {
      modules.add(directorySegments[0] ?? "root");
    } else {
      modules.add("root");
    }
    if (modules.size >= MAX_MODULES) break;
  }
  return [...modules];
}

function collectSymbols(patch: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  const addedLines = addedContent(patch).join("\n");
  if (!addedLines) {
    return symbols;
  }

  for (const pattern of SYMBOL_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of addedLines.matchAll(pattern)) {
      const name = match[1]?.trim();
      if (!name || name.length < 2 || GENERIC_IDENTIFIERS.has(name.toLowerCase())) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      symbols.push(name);
      if (symbols.length >= MAX_SYMBOLS) return symbols;
    }
  }

  if (symbols.length === 0) {
    // 没有声明关键字时，用新增行里的高频标识符兜底（例如只改调用点）。
    const counts = new Map<string, number>();
    for (const match of addedLines.matchAll(/\b[A-Za-z_$][\w$]{3,}\b/gu)) {
      const token = match[0];
      if (!token || GENERIC_IDENTIFIERS.has(token.toLowerCase())) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    const ranked = [...counts.entries()].sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1];
      return left[0] < right[0] ? -1 : 1;
    });
    for (const [token] of ranked) {
      symbols.push(token);
      if (symbols.length >= 5) break;
    }
  }
  return symbols;
}

function collectEdgeCases(body: string, subject: string, patch: string): string[] {
  const candidates: string[] = [];
  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.replace(/^[-*>\s]+/u, "").trim();
    if (!line || line.length < 8) continue;
    if (EDGE_CASE_KEYWORDS.test(line)) {
      candidates.push(line);
    }
    if (candidates.length >= MAX_EDGE_CASES) break;
  }

  if (candidates.length === 0) {
    for (const line of addedContent(patch)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("//") && !trimmed.startsWith("#") && !trimmed.startsWith("*")) {
        continue;
      }
      if (trimmed.length >= 8 && EDGE_CASE_KEYWORDS.test(trimmed)) {
        candidates.push(trimmed.replace(/^[/#*\s]+/u, ""));
      }
      if (candidates.length >= MAX_EDGE_CASES) break;
    }
  }

  // 没有正文/注释证据时，fix 类提交的标题本身就是“修过什么边界”的最小证据。
  if (candidates.length === 0 && EDGE_CASE_KEYWORDS.test(subject)) {
    candidates.push(subject);
  }

  return candidates.map((item) => clamp(item, MAX_EDGE_CASE_CHARS));
}

function addedContent(patch: string): string[] {
  const lines: string[] = [];
  for (const rawLine of patch.split(/\r?\n/u)) {
    if (rawLine.startsWith("+++") || rawLine.startsWith("@@")) continue;
    if (rawLine.startsWith("+")) {
      lines.push(rawLine.slice(1));
    }
  }
  return lines;
}

function firstLine(value: string): string {
  return (
    value
      .split(/\r?\n/u)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ""
  );
}

function clamp(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}
