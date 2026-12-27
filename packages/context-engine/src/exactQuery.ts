import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type {
  ContextEngineLogger,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryResult,
} from "./contract.js";
import { toWorkspaceRelative } from "./paths.js";
import { createChangeFilter, scanWorkspace } from "./scanner.js";
import {
  type ExactMatch,
  exactMatchSnippets,
  isContextSymbolKind,
  MAX_ITEMS_PER_FILE,
  selectNonOverlappingItems,
} from "./snippet.js";
import { queryFtsChunks, queryTrigramChunks } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import { buildFtsOrMatchQuery, tokenizeQuery } from "./tokenizer.js";
/** v3 literal/regex 精确检索：索引只收窄候选，实时原文负责最终命中。 */
const MAX_EXACT_SCAN_FILES = 20_000;
const DEFAULT_EXACT_MAX_FILE_BYTES = 1_572_864; // 1.5 MiB，与建库扫描一致
const EXACT_SCAN_CONCURRENCY = 8;
const MAX_EXACT_OFFSETS_PER_TEXT = 40;
const MAX_EXACT_CANDIDATE_CHUNKS = 240;
const MAX_EXACT_ITEMS = 200;
const MAX_REQUIRED_PROBES = 6;
const MAX_FTS_QUERY_CHARS = 512;
const EXACT_TRIGRAM_CANDIDATE_LIMIT = 60;
const EXACT_FTS_CANDIDATE_LIMIT = 120;
/** 正则长度、嵌套量词与反向引用上限：拒绝高风险模式，避免 Host 主线程被 ReDoS 卡住。 */
const MAX_REGEX_PATTERN_CHARS = 500;
const BACKREFERENCE_PATTERN = /\\(?:[1-9]\d*|k<[^>]+>)/u;
export interface ExactQueryDeps {
  logger: ContextEngineLogger;
  /** 本次读取的本地取消信号；不放进跨进程的 ContextQueryInput。 */
  signal?: AbortSignal;
  indexReady?: boolean;
  /** 写入者已收到通知到提交新完成代之间，不能复用旧索引（包括零命中）。 */
  isIndexCurrent?: () => boolean;
  maxScanFiles?: number;
  maxFileBytes?: number;
  extraIgnore?: readonly string[];
}
export interface ExactQueryInput {
  store: ContextSqliteStore;
  queryInput: ContextQueryInput;
  deps: ExactQueryDeps;
  mode: "literal" | "regex";
  rawQuery: string;
  limit: number;
  overlayByPath: ReadonlyMap<string, string>;
}
interface ExactMatchResult {
  matches: ExactMatch[];
  truncated: boolean;
}
interface ExactMatcher {
  findMatches(text: string): ExactMatchResult;
}
type IndexFallbackReason =
  | "candidate-insufficient"
  | "truncated"
  | "failed-files"
  | "error"
  | "stale-file";
interface CandidateCollection {
  ids: string[];
  truncated: boolean;
}
interface ExactCandidate {
  filePath: string;
  sha256: string | null;
  startLine: number;
  endLine: number;
  symbolName: string | null;
  kind: string | null;
  signature: string | null;
}
interface IndexCollection {
  items: ContextQueryItem[];
  fallbackReasons: Set<IndexFallbackReason>;
  attemptedPaths: Set<string>;
  isCurrent: () => boolean;
  readError?: Error;
}
interface WorkspaceScanResult {
  items: ContextQueryItem[];
  truncated: boolean;
  failedFiles: number;
  readError?: Error;
}
type WorkspaceTextFile =
  | { kind: "ok"; content: string; bytes: Buffer }
  | { kind: "skip"; reason: "outside" | "ignored" | "missing" | "symlink" | "not-file" | "too-large" | "binary" }
  | { kind: "error"; error: Error };

export async function executeExactQuery(input: ExactQueryInput): Promise<ContextQueryResult> {
  const { store, deps, mode, rawQuery, limit } = input;
  deps.signal?.throwIfAborted();
  const matcher = buildExactMatcher(mode, rawQuery);
  if (!matcher || !rawQuery) {
    // 正则非法或命中风险超过安全上限：确定性空结果，绝不把异常抛给工具调用方。
    return { items: [], total: 0, usedVectors: false };
  }
  const overlayItems = collectOverlayMatches(input, matcher);
  const snapshot = captureExactIndex(input);
  const probes = snapshot ? buildExactProbes(mode, rawQuery) : [];
  let reason: string;
  let indexed: IndexCollection | undefined;
  if (!snapshot) reason = "index-unready";
  else if (!store.db.prepare("SELECT 1 FROM chunks LIMIT 1").get()) reason = "index-empty";
  else if (!probes.length) reason = "no-required-index-probe";
  else {
    const candidates = collectExactCandidateChunkIds(store, rawQuery, probes);
    const result = await collectIndexMatches(input, matcher, candidates, snapshot);
    deps.signal?.throwIfAborted();
    // 不能沿用旧代的符号归属、已验证路径，甚至不能沿用它的零命中。
    if (!result || !snapshot.isCurrent()) {
      reason = "index-changed";
    } else {
      const partial = result.fallbackReasons.size > 0;
      const visible = finalizeExactResult([...result.items, ...overlayItems], limit, partial);
      // 健康索引的零命中不是缺库。反过来，部分结果即使已填满去重后的窗口，仍然只是线索。
      if (!partial || visible.items.length >= resolveExactLimit(limit)) return visible;
      indexed = result;
      reason = `index-${[...result.fallbackReasons].join(",")}`;
    }
  }
  deps.logger.debug("context-engine: literal/regex using bounded live fallback", reason);
  return scanWorkspaceForMatches(input, matcher, overlayItems, reason, indexed);
}

function captureExactIndex({ store, deps }: ExactQueryInput) {
  if (deps.indexReady === false || deps.isIndexCurrent?.() === false) return null;
  const marker = store.getIndexMarker();
  if (!marker.complete || marker.lastError) return null;
  // 无代号旧库用 data_version 辅助识别同一时间戳的外部改写；新库补写向量不影响代码代。
  const version = marker.generation === null ? store.getDataVersion() : null;
  const truncated = store.getMeta("truncated");
  const failed = store.getMeta("failed_file_count");
  if (truncated !== null && truncated !== "0" && truncated !== "1") {
    throw new Error("context-engine: invalid truncated marker");
  }
  if (failed !== null && (!failed.trim() || !Number.isSafeInteger(Number(failed)) || Number(failed) < 0)) {
    throw new Error("context-engine: invalid failed_file_count");
  }
  return {
    truncated: truncated === "1",
    failed: Number(failed) > 0,
    isCurrent() {
      deps.signal?.throwIfAborted();
      if (deps.isIndexCurrent?.() === false) return false;
      // 增量失败只更新失败集合，不一定换代；同样不能继续发布“完整”的查询结果。
      if (store.getMeta("truncated") !== truncated || store.getMeta("failed_file_count") !== failed) return false;
      const current = store.getIndexMarker();
      return current.complete && !current.lastError && current.generation === marker.generation &&
        current.lastIndexedAt === marker.lastIndexedAt && (version === null || store.getDataVersion() === version);
    },
  };
}

function buildExactProbes(mode: "literal" | "regex", rawQuery: string): string[] {
  if (mode === "regex") return extractRequiredRegexProbes(rawQuery);
  // 切片按整行保存且换行统一为 LF。取行内连续原文，不跨 CRLF 拼探针，也不依赖会被跳过的纯空白块。
  // 用 Unicode 码点计数；三字母、标点和引号也都是合法的 trigram。
  const probes = new Set<string>();
  for (const [literal] of rawQuery.matchAll(/[^\r\n]{3,64}/gu)) {
    if (literal.trim() && !literal.includes("\u0000")) probes.add(`"${literal.replaceAll('"', '""')}"`);
    if (probes.size >= MAX_REQUIRED_PROBES) break;
  }
  return [...probes];
}
/**
 * 保守提取正则的必选字面量：任何未证明为所有匹配共有的分支/可选段都会放弃索引候选，
 * 避免把「某个分支的 token」误当成必要条件而漏掉其它分支的命中。
 */
function extractRequiredRegexProbes(rawQuery: string): string[] {
  if (regexHasUnprovenShape(rawQuery)) return [];
  const literals: string[] = [];
  let current = "";
  let inClass = false;
  const flush = (): void => {
    if (current) literals.push(current);
    current = "";
  };
  for (let index = 0; index < rawQuery.length; index += 1) {
    const char = rawQuery[index]!;
    if (inClass) {
      if (char === "\\" && index + 1 < rawQuery.length) index += 1;
      else if (char === "]") inClass = false;
      continue;
    }
    if (char === "\\") {
      const escaped = rawQuery[index + 1];
      if (!escaped) {
        flush();
        continue;
      }
      index += 1;
      if (/[dDsSwWpPkKbBAZu]/u.test(escaped)) flush();
      else current += escaped;
    } else if (char === "[") {
      flush();
      inClass = true;
    } else if (char === "(") {
      flush();
      const marker = rawQuery[index + 1] === "?" ? rawQuery[index + 2] : undefined;
      if (marker === ":" || marker === "=" || marker === "!") index += 2;
      else if (marker === "<") {
        const lookaround = rawQuery[index + 3];
        if (lookaround === "=" || lookaround === "!") index += 3;
        else {
          const end = rawQuery.indexOf(">", index + 3);
          if (end >= 0) index = end;
        }
      }
    } else if (char === "{") {
      // 重复次数不是源码中的数字；未转义的点也是通配符，不能把 foo.bar 拼成必选字面量。
      flush();
      const end = rawQuery.indexOf("}", index + 1);
      if (end < 0) return [];
      index = end;
    } else if (/[A-Za-z0-9_/:-]/u.test(char)) {
      current += char;
    } else {
      flush();
    }
  }
  flush();
  return dedupeProbes(
    literals
      .filter((literal) => Array.from(literal).length >= 3)
      .map((literal) => `"${literal.replace(/"/gu, '""')}"`),
  ).slice(0, MAX_REQUIRED_PROBES);
}
/** 分支、可选量词和不完整字符类都无法证明共有字面量，宁可回退而不漏报。 */
function regexHasUnprovenShape(pattern: string): boolean {
  let inClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "\\") {
      const escaped = pattern[index + 1];
      // `\\xNN` / `\\uNNNN` / `\\n` / `\\p{...}` 等转义不能按源码字符拼探针；
      // 误拼会把真实命中变成索引假阴性，因此交给有界扫盘而不是猜字面量。
      if (escaped && /[xXuUcC0-9nrtfvPp]/u.test(escaped)) return true;
      index += 1;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(" && pattern[index + 1] === "?") {
      const marker = pattern[index + 2];
      // 只跳过已确认的分组前缀。转义左括号后的 ? 仍是可选量词，负向断言也不能提供必选词。
      if (marker !== ":" && marker !== "=" && !(marker === "<" && pattern[index + 3] !== "!")) return true;
      index += 1;
      continue;
    }
    if (char === "|" || char === "*" || char === "?") return true;
    if (char === "{") {
      const end = pattern.indexOf("}", index + 1);
      if (end < 0) return true;
      const quantifier = pattern.slice(index + 1, end).trim();
      if (quantifier.startsWith("0") || quantifier.includes(",0")) return true;
      index = end;
    }
  }
  return inClass;
}
/**
 * 判断量词是否嵌套在另一个量词内部，而不是只匹配一层 `(a+)+`。
 *
 * 修复依据：原先的正则常量漏掉 `?`、`{m,n}`、多层分组和量词包裹的分支，像
 * `(a{1,3})+`、`(a|aa)+` 仍会把危险模式交给 JS RegExp。这里只做有限状态扫描；无法证明结构安全时，
 * 由调用方拒绝模式，不把解析失败当作可执行。
 */
function hasNestedQuantifier(pattern: string): boolean {
  interface GroupState {
    containsQuantifier: boolean;
    containsAlternation: boolean;
  }

  const groups: GroupState[] = [];
  let lastClosedGroup: GroupState | undefined;
  let inClass = false;
  const markOpenGroups = (field: "containsQuantifier" | "containsAlternation"): void => {
    for (const group of groups) group[field] = true;
  };
  const isGroupMarker = (index: number): boolean => {
    if (pattern[index - 1] !== "(" || pattern[index] !== "?") return false;
    return [":", "=", "!", "<"].includes(pattern[index + 1] ?? "");
  };

  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "\\") {
      index += 1;
      lastClosedGroup = undefined;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      lastClosedGroup = undefined;
      continue;
    }
    if (char === "[") {
      inClass = true;
      lastClosedGroup = undefined;
      continue;
    }
    if (char === "(") {
      groups.push({ containsQuantifier: false, containsAlternation: false });
      lastClosedGroup = undefined;
      continue;
    }
    if (char === ")") {
      const closed = groups.pop();
      if (closed?.containsQuantifier) markOpenGroups("containsQuantifier");
      if (closed?.containsAlternation) markOpenGroups("containsAlternation");
      lastClosedGroup = closed;
      continue;
    }
    if (char === "|") {
      markOpenGroups("containsAlternation");
      lastClosedGroup = undefined;
      continue;
    }
    if (isGroupMarker(index)) {
      lastClosedGroup = undefined;
      continue;
    }

    let quantifierEnd = -1;
    if (char === "*" || char === "+" || char === "?") {
      quantifierEnd = index;
    } else if (char === "{") {
      const end = pattern.indexOf("}", index + 1);
      const body = end >= 0 ? pattern.slice(index + 1, end).trim() : "";
      if (end >= 0 && /^\d+(?:,\d*)?$/u.test(body)) quantifierEnd = end;
    }
    if (quantifierEnd >= 0) {
      // 量词作用于刚闭合的分组时，组内已有量词或分支即构成高风险嵌套；否则它至少
      // 让所有外层分组带有量词，供后续外层量词判断。
      if (lastClosedGroup?.containsQuantifier || lastClosedGroup?.containsAlternation) return true;
      markOpenGroups("containsQuantifier");
      lastClosedGroup = undefined;
      index = quantifierEnd;
      continue;
    }
    lastClosedGroup = undefined;
  }
  return false;
}
function dedupeProbes(probes: readonly string[]): string[] {
  return [...new Set(probes)];
}
function buildExactMatcher(mode: "literal" | "regex", rawQuery: string): ExactMatcher | null {
  if (mode === "literal") {
    const needle = rawQuery;
    return {
      findMatches(text: string): ExactMatchResult {
        if (!needle) return { matches: [], truncated: false };
        const matches: ExactMatch[] = [];
        let from = 0;
        while (matches.length < MAX_EXACT_OFFSETS_PER_TEXT) {
          const index = text.indexOf(needle, from);
          if (index < 0) return { matches, truncated: false };
          matches.push({ startOffset: index, endOffset: index + needle.length });
          from = index + Math.max(1, needle.length);
        }
        return { matches, truncated: true };
      },
    };
  }
  if (
    rawQuery.length > MAX_REGEX_PATTERN_CHARS ||
    hasNestedQuantifier(rawQuery) ||
    BACKREFERENCE_PATTERN.test(rawQuery)
  ) {
    // 安全策略拒绝：宁可空结果，也不让一个模式把 Host 主线程挂死。
    return null;
  }
  let regex: RegExp;
  try {
    regex = new RegExp(rawQuery, "gu");
  } catch {
    return null;
  }
  return {
    findMatches(text: string): ExactMatchResult {
      const matches: ExactMatch[] = [];
      regex.lastIndex = 0;
      try {
        while (matches.length < MAX_EXACT_OFFSETS_PER_TEXT) {
          const match = regex.exec(text);
          if (match === null) return { matches, truncated: false };
          matches.push({ startOffset: match.index, endOffset: match.index + match[0].length });
          // 零宽匹配不会推进 lastIndex；按 Unicode code point 前进，避免落在代理项中
          // 造成重复/错误行号，同时保证空模式不会死循环。
          if (match[0].length === 0) regex.lastIndex = advanceEmptyRegexIndex(text, match.index);
        }
        return { matches, truncated: true };
      } finally {
        regex.lastIndex = 0;
      }
    },
  };
}
function advanceEmptyRegexIndex(text: string, index: number): number {
  if (index >= text.length) return text.length + 1;
  const codePoint = text.codePointAt(index);
  return index + (codePoint !== undefined && codePoint > 0xffff ? 2 : 1);
}

/** 三条来源共用同一行号、裁剪与计分逻辑；只有核对过原文的完整切片才能提供符号信息。 */
function matchLiveText(
  input: ExactQueryInput,
  matcher: ExactMatcher,
  filePath: string,
  content: string,
  chunks: readonly ExactCandidate[] = [],
): ContextQueryItem[] {
  const { matches, truncated } = matcher.findMatches(content);
  if (!matches.length) return [];
  if (truncated) input.deps.logger.debug("context-engine: exact file matches truncated", filePath);
  const dirty = input.overlayByPath.has(filePath);
  return exactMatchSnippets(content, matches, chunks).map<ContextQueryItem>(({ owner, score, ...snippet }) => {
    // 探针只定位文件；跨块命中已在整份原文上核实，只省略归属，不因缺少单块归属再扫全仓。
    return {
      filePath,
      ...snippet,
      ...(owner?.symbolName ? { symbolName: owner.symbolName } : {}),
      ...(owner?.kind && isContextSymbolKind(owner.kind) ? { kind: owner.kind } : {}),
      ...(owner?.signature ? { signature: owner.signature } : {}),
      score: score + (dirty ? 0.5 : 0),
      matchReasons: dirty ? [input.mode, "dirty_overlay"] : [input.mode],
      ...(dirty ? { isDirtyOverlay: true } : {}),
    };
  });
}

function collectOverlayMatches(input: ExactQueryInput, matcher: ExactMatcher): ContextQueryItem[] {
  const items: ContextQueryItem[] = [];
  for (const [filePath, content] of input.overlayByPath) {
    input.deps.signal?.throwIfAborted();
    items.push(...matchLiveText(input, matcher, filePath, content));
  }
  return items;
}

async function collectIndexMatches(
  input: ExactQueryInput,
  matcher: ExactMatcher,
  candidates: CandidateCollection,
  snapshot: NonNullable<ReturnType<typeof captureExactIndex>>,
): Promise<IndexCollection | undefined> {
  const { store, deps } = input;
  const result: IndexCollection = {
    items: [], fallbackReasons: new Set(), attemptedPaths: new Set(), isCurrent: snapshot.isCurrent,
  };
  const { fallbackReasons } = result;
  // 完成代不保证覆盖全仓；读取失败的路径甚至可能没有旧 chunk。文本降级仍有 FTS，不算缺失。
  if (candidates.truncated || snapshot.truncated) fallbackReasons.add("truncated");
  if (snapshot.failed) fallbackReasons.add("failed-files");
  if (!candidates.ids.length) return result;
  const chunks = loadExactCandidates(store, candidates.ids);
  if (chunks.length < candidates.ids.length) fallbackReasons.add("candidate-insufficient");
  const chunksByFile = new Map<string, ExactCandidate[]>();
  for (const chunk of chunks) {
    if (input.overlayByPath.has(chunk.filePath)) continue;
    const list = chunksByFile.get(chunk.filePath) ?? [];
    list.push(chunk);
    chunksByFile.set(chunk.filePath, list);
  }
  // 零候选和被空草稿完全遮蔽的候选都不需要碰文件系统。
  if (!chunksByFile.size) return result;
  const workspaceRoot = await realpath(input.queryInput.workspacePath);
  if (!snapshot.isCurrent()) return undefined;
  // 索引生成后忽略规则可能已经变化。复用定向增量的路径过滤器，不为此枚举整仓。
  const included = createChangeFilter(workspaceRoot, deps.extraIgnore ?? [], deps.signal ?? new AbortController().signal);
  for await (const batch of readLiveBatches(input, workspaceRoot, [...chunksByFile.keys()], included)) {
    if (!snapshot.isCurrent()) return undefined;
    for (const { filePath, file } of batch) {
      result.attemptedPaths.add(filePath);
      if (file.kind === "error") {
        if (!result.readError) deps.logger.warn("context-engine: exact candidate file read failed", filePath, file.error);
        result.readError ??= file.error;
        fallbackReasons.add("error");
        continue;
      }
      if (file.kind === "skip") {
        fallbackReasons.add("stale-file");
        continue;
      }
      // 同长改写和还原 mtime 都能绕过 stat；按建库时的原始字节（含 BOM）复核，
      // 不把旧 symbolName / signature 挂到恰好仍在同一行的实时命中上。
      const owners = chunksByFile.get(filePath)!;
      const current = owners[0]?.sha256 === createHash("sha256").update(file.bytes).digest("hex");
      if (!current) fallbackReasons.add("stale-file");
      result.items.push(...matchLiveText(input, matcher, filePath, file.content, current ? owners : []));
    }
  }
  return result;
}

function collectExactCandidateChunkIds(
  store: ContextSqliteStore,
  rawQuery: string,
  requiredProbes: readonly string[],
): CandidateCollection {
  const ids = new Set<string>();
  let narrowest: string[] | undefined;
  const add = (hits: readonly string[]): void => {
    for (const id of hits) {
      if (ids.size >= MAX_EXACT_CANDIDATE_CHUNKS) break;
      ids.add(id);
    }
  };
  for (const probe of requiredProbes) {
    // 每个探针都是必要条件，任一完整窗口已覆盖全部候选文件。不能交集切片 ID：多行命中可跨块。
    const hits = queryTrigramChunks(store, `raw_text : ${probe}`, EXACT_TRIGRAM_CANDIDATE_LIMIT + 1);
    if (!hits.length) return { ids: [], truncated: false };
    if (hits.length <= EXACT_TRIGRAM_CANDIDATE_LIMIT) {
      if (!narrowest || hits.length < narrowest.length) narrowest = hits;
    } else {
      add(hits.slice(0, EXACT_TRIGRAM_CANDIDATE_LIMIT));
    }
  }
  // 通用词的 OR 召回只在所有探针都被截断时补位，否则反而会把健康的零命中变成全仓补扫。
  if (narrowest) return { ids: narrowest, truncated: false };
  if (ids.size < MAX_EXACT_CANDIDATE_CHUNKS) {
    const matchExpr = buildFtsOrMatchQuery(tokenizeQuery(rawQuery.slice(0, MAX_FTS_QUERY_CHARS)));
    if (matchExpr) add(queryFtsChunks(store, matchExpr, EXACT_FTS_CANDIDATE_LIMIT).map((hit) => hit.chunkId));
  }
  return { ids: [...ids], truncated: true };
}

function loadExactCandidates(store: ContextSqliteStore, ids: readonly string[]): ExactCandidate[] {
  // 只读定位信息和同一快照的文件哈希。超长单行会让一个切片占满文件预算，不要把数百份正文搬进内存。
  const placeholders = ids.map(() => "?").join(", ");
  return store.db.prepare(
    `SELECT c.file_path AS filePath, f.sha256, c.start_line AS startLine, c.end_line AS endLine,
            c.symbol_name AS symbolName, c.kind, c.signature
       FROM chunks c LEFT JOIN files f ON f.file_path = c.file_path
       WHERE c.id IN (${placeholders}) ORDER BY c.file_path, c.start_line, c.chunk_index`,
  ).all(...ids) as unknown as ExactCandidate[];
}

async function scanWorkspaceForMatches(
  input: ExactQueryInput,
  matcher: ExactMatcher,
  overlayItems: readonly ContextQueryItem[],
  reason: string,
  indexed?: IndexCollection,
): Promise<ContextQueryResult> {
  const { signal, logger, extraIgnore } = input.deps;
  signal?.throwIfAborted();
  const maxFiles = resolveMaxScanFiles(input);
  const workspaceRoot = maxFiles ? await realpath(input.queryInput.workspacePath) : input.queryInput.workspacePath;
  signal?.throwIfAborted();
  if (indexed && !indexed.isCurrent()) indexed = undefined;
  const scan = await scanWorkspace({
    workspacePath: workspaceRoot,
    maxFiles,
    extraIgnore: extraIgnore ?? [],
    logger,
  });
  signal?.throwIfAborted();
  if (indexed && !indexed.isCurrent()) indexed = undefined;
  // 根目录、子目录或忽略规则读取失败不能伪装成一次成功的空查询。单纯达到深度/数量预算则只标截断。
  const unreadable = scan.unreadableDirectories?.[0];
  const scanned: WorkspaceScanResult = {
    items: [], truncated: scan.truncated || scan.incomplete === true, failedFiles: 0,
  };
  if (unreadable !== undefined) {
    scanned.readError = new Error(`context-engine: cannot scan ${unreadable || "workspace root"} or read its ignore rules`);
  } else if (!scan.files.length && scan.incomplete) {
    scanned.readError = new Error("context-engine: incomplete workspace scan or invalid ignore rules");
  }
  const paths: string[] = [];
  const deferred: string[] = [];
  for (const { path } of scan.files) {
    if (input.overlayByPath.has(path)) continue;
    // 只在同一完成代内复用核验结果。延后的路径仍属于同一个扫描窗口，换代也不再枚举第二遍。
    if (indexed?.attemptedPaths.has(path)) deferred.push(path);
    else paths.push(path);
  }
  await appendScannedMatches(input, matcher, workspaceRoot, paths, scanned);
  signal?.throwIfAborted();
  if (indexed && !indexed.isCurrent()) {
    indexed = undefined;
    await appendScannedMatches(input, matcher, workspaceRoot, deferred, scanned);
    signal?.throwIfAborted();
  }
  logScanOutcome(input, scanned, reason);
  signal?.throwIfAborted();
  const result = finalizeExactResult([...(indexed?.items ?? []), ...scanned.items, ...overlayItems], input.limit, true);
  const failure = indexed?.readError ?? scanned.readError;
  if (!result.items.length && failure) throw failure;
  return result;
}

async function appendScannedMatches(
  input: ExactQueryInput,
  matcher: ExactMatcher,
  workspaceRoot: string,
  paths: readonly string[],
  scanned: WorkspaceScanResult,
): Promise<void> {
  const itemCap = Math.min(MAX_EXACT_ITEMS, resolveExactLimit(input.limit) * MAX_ITEMS_PER_FILE);
  const { items } = scanned;
  if (items.length >= itemCap) return;
  for await (const batch of readLiveBatches(input, workspaceRoot, paths)) {
    for (const { filePath, file } of batch) {
      if (file.kind === "error") {
        if (!scanned.failedFiles) input.deps.logger.warn("context-engine: exact scan file read failed", filePath, file.error);
        scanned.readError ??= file.error;
        scanned.failedFiles += 1;
      } else if (file.kind === "ok" && items.length < itemCap) {
        const matches = matchLiveText(input, matcher, filePath, file.content);
        if (matches.length) {
          items.push(...selectNonOverlappingItems(matches.sort(compareExactItems), itemCap - items.length));
        }
      }
    }
    if (items.length >= itemCap) {
      scanned.truncated = true;
      break;
    }
  }
}

/** 稳定按输入顺序收批；失败或取消先等本批句柄归还，不再准入下一批，也不留后台读者。 */
async function* readLiveBatches(
  input: ExactQueryInput,
  workspaceRoot: string,
  paths: readonly string[],
  included?: ReturnType<typeof createChangeFilter>,
) {
  const { signal } = input.deps;
  const maxFileBytes = resolveMaxFileBytes(input);
  for (let cursor = 0; cursor < paths.length; cursor += EXACT_SCAN_CONCURRENCY) {
    signal?.throwIfAborted();
    const batch = paths.slice(cursor, cursor + EXACT_SCAN_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(async (filePath) => ({
      filePath,
      file: await readWorkspaceTextFile(workspaceRoot, filePath, maxFileBytes, signal, included),
    })));
    signal?.throwIfAborted();
    yield results.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }
}

/**
 * 两条读取路径共用同一套边界：真实路径必须留在 workspace 内，最终目录项不能是符号链接，
 * 内容通过已打开句柄最多读取 `maxFileBytes + 1` 字节。这样即使 stat 之后文件增长，也不会越过本轮预算。
 */
async function readWorkspaceTextFile(
  workspaceRoot: string,
  filePath: string,
  maxFileBytes: number,
  signal?: AbortSignal,
  included?: ReturnType<typeof createChangeFilter>,
): Promise<WorkspaceTextFile> {
  signal?.throwIfAborted();
  // 先验证规范路径再读祖先忽略规则，防止别名路径绕过草稿覆盖或访问仓外目录。
  if (filePath.includes("\u0000") || toWorkspaceRelative(workspaceRoot, filePath) !== filePath) {
    return { kind: "skip", reason: "outside" };
  }
  const candidatePath = join(workspaceRoot, filePath);
  try {
    if (included && !(await included(filePath))) return { kind: "skip", reason: "ignored" };
    signal?.throwIfAborted();
    const resolvedPath = await realpath(candidatePath);
    signal?.throwIfAborted();
    if (!isInsideWorkspace(workspaceRoot, resolvedPath)) return { kind: "skip", reason: "outside" };
    // 已入库的父目录也可能被换成指向仓内别处的软链，不能把目标文件算到旧路径上。
    if (relative(candidatePath, resolvedPath)) return { kind: "skip", reason: "symlink" };
    const entry = await lstat(candidatePath);
    signal?.throwIfAborted();
    if (entry.isSymbolicLink()) return { kind: "skip", reason: "symlink" };
    if (!entry.isFile()) return { kind: "skip", reason: "not-file" };
    const handle = await open(resolvedPath, "r");
    try {
      signal?.throwIfAborted();
      const info = await handle.stat();
      signal?.throwIfAborted();
      if (!info.isFile() || info.size === 0) return { kind: "skip", reason: "not-file" };
      if (info.size > maxFileBytes) return { kind: "skip", reason: "too-large" };
      if (info.dev !== entry.dev || info.ino !== entry.ino) {
        return { kind: "error", error: new Error("context-engine: file replaced before open") };
      }
      // 只按实际大小多取一个字节，避免每读一个小文件都分配 1.5 MiB。读途中若发生
      // 增长、收缩或改写，不把两个版本拼成能用于引用的原文。
      const buffer = Buffer.allocUnsafe(info.size + 1);
      let total = 0;
      while (total < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      signal?.throwIfAborted();
      // 编辑器常用临时文件原子替换。原句柄的 stat 仍然稳定，必须再对照当前目录项。
      const after = await lstat(candidatePath);
      signal?.throwIfAborted();
      if (!after.isFile() || after.dev !== info.dev || after.ino !== info.ino || total !== info.size ||
          after.size !== total || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
        return { kind: "error", error: new Error(`context-engine: ${filePath} changed while reading`) };
      }
      const bytes = buffer.subarray(0, total);
      const content = bytes.toString("utf8").replace(/^\uFEFF/u, "");
      if (!content || content.includes("\u0000")) return { kind: "skip", reason: "binary" };
      return { kind: "ok", content, bytes };
    } finally {
      await handle.close();
    }
  } catch (error) {
    // 只降级单文件的系统 I/O 故障。取消（包括自定义 reason）和程序错误不能变成空结果。
    signal?.throwIfAborted();
    if (!(error instanceof Error) || error.name === "AbortError" || !("code" in error) ||
        typeof error.code !== "string" || !/^E[A-Z0-9]+$/u.test(error.code)) throw error;
    // 快照后被删除或父目录消失是正常失效；权限、设备和读盘故障不能被当成同一种零命中。
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { kind: "skip", reason: "missing" };
    return { kind: "error", error };
  }
}
function isInsideWorkspace(workspaceRoot: string, candidatePath: string): boolean {
  const child = relative(workspaceRoot, candidatePath);
  return Boolean(
    child &&
      !isAbsolute(child) &&
      child !== ".." &&
      !child.startsWith("../") &&
      !child.startsWith("..\\"),
  );
}

function compareExactItems(a: ContextQueryItem, b: ContextQueryItem): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.filePath !== b.filePath) return a.filePath < b.filePath ? -1 : 1;
  return a.startLine - b.startLine;
}

function logScanOutcome(input: ExactQueryInput, scan: WorkspaceScanResult, reason: string): void {
  if (scan.truncated) {
    input.deps.logger.warn(
      `context-engine: literal/regex scan truncated (${reason}); empty is not proof of no match`,
    );
  }
  if (scan.failedFiles > 0) {
    input.deps.logger.warn(
      `context-engine: literal/regex scan skipped ${scan.failedFiles} unreadable files (${reason})`,
    );
  }
}
function finalizeExactResult(
  rawItems: readonly ContextQueryItem[],
  limit: number,
  indexMiss: boolean,
): ContextQueryResult {
  const sorted = [...rawItems].sort(compareExactItems);
  const items = selectNonOverlappingItems(sorted, resolveExactLimit(limit));
  return {
    items,
    total: items.length,
    usedVectors: false,
    ...(indexMiss ? { indexMiss: true } : {}),
  };
}

function resolveExactLimit(limit: number): number {
  // 直接内核调用也可能传入非有限数；先收敛预算，避免 NaN 让 select/scan 失去上限。
  if (!Number.isFinite(limit)) return limit === Infinity ? MAX_EXACT_ITEMS : 1;
  return Math.min(MAX_EXACT_ITEMS, Math.max(1, Math.floor(limit)));
}
function resolveMaxScanFiles(input: ExactQueryInput): number {
  const configured = input.deps.maxScanFiles;
  const requested = configured !== undefined && Number.isFinite(configured)
    ? Math.floor(configured)
    : MAX_EXACT_SCAN_FILES;
  return Math.min(MAX_EXACT_SCAN_FILES, Math.max(0, requested));
}
function resolveMaxFileBytes(input: ExactQueryInput): number {
  const configured = input.deps.maxFileBytes;
  // 上层引擎负责默认配置；内核调用方显式给出的更小预算不能被放宽到 1 KiB。
  if (configured === undefined || !Number.isFinite(configured)) return DEFAULT_EXACT_MAX_FILE_BYTES;
  return Math.max(0, Math.floor(configured));
}
