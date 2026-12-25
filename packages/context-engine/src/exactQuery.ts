import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  ContextEngineLogger,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryResult,
} from "./contract.js";
import { mapLimit } from "./async.js";
import { scanWorkspace } from "./scanner.js";
import { clampSnippet, isContextSymbolKind, MAX_SNIPPET_LINES, selectNonOverlappingItems } from "./snippet.js";
import { loadChunksByIds, queryFtsChunks, queryTrigramChunks } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import { buildFtsOrMatchQuery, extractTrigramProbes, tokenizeQuery } from "./tokenizer.js";

/**
 * v3 M1：literal / regex 精确检索路。
 *
 * 设计约束（与规格一致）：
 * 1. **先索引、后验证**：trigram/FTS 只用来收窄候选，命中必须在原文上重新验证；
 * 2. **索引缺席也能工作**：库为空/未就绪时做有界扫盘，结果标记 `indexMiss: true`；
 * 3. **有界**：扫盘遵守 scanner 黑名单/gitignore、单文件字节上限与 20k 文件硬上限，
 *    并在凑够候选后提前收敛；
 * 4. **dirtyOverlays 优先**：未保存内容在两条路径里都参与，且覆盖同路径磁盘结果；
 * 5. 默认 hybrid 路径完全不受影响（本模块只被显式 `mode` 调用）。
 */

const MAX_EXACT_SCAN_FILES = 20_000;
const DEFAULT_EXACT_MAX_FILE_BYTES = 1_572_864; // 1.5 MiB，与建库扫描一致
const EXACT_SCAN_CONCURRENCY = 8;
const MAX_EXACT_OFFSETS_PER_TEXT = 40;
const MAX_EXACT_CANDIDATE_CHUNKS = 240;
const MAX_EXACT_ITEMS = 200;
/**
 * 正则安全上限（v3）。
 *
 * JS `RegExp` 没有线性时间保证，`(a+)+`、`(.*)*`、反向引用都会灾难性回溯；
 * 我们禁原生插件，也用不了 RE2。这里做两件事：
 * 1. 超过 500 字符的模式直接拒绝（正常代码检索不需要）；
 * 2. 拒绝嵌套量词与反向引用这两类最常见 ReDoS 形状。
 * 单文件 1.5MiB 上限仍保留；被拒绝的模式返回确定性空结果，绝不挂住主线程。
 */
const MAX_REGEX_PATTERN_CHARS = 500;
const NESTED_QUANTIFIER_PATTERN = /\((?:[^()\\]|\\.)*[*+](?:[^()\\]|\\.)*\)[*+]/u;
const BACKREFERENCE_PATTERN = /\\[1-9]/u;

export interface ExactQueryDeps {
  logger: ContextEngineLogger;
  /** 索引是否就绪；未就绪时索引是半成品，直接扫盘。 */
  indexReady?: boolean;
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
  /** workspace 相对路径 → 未保存内容。 */
  overlayByPath: ReadonlyMap<string, string>;
}

/**
 * 文本匹配器：返回命中字符偏移。
 *
 * 用偏移而不是「逐行 test」：跨行正则（`foo\s+bar`）才有意义，
 * 行号由调用方一次性扫描换行符换算，避免每个命中都 O(n) 回溯。
 */
interface ExactMatcher {
  findMatchOffsets(text: string): number[];
}

export async function executeExactQuery(input: ExactQueryInput): Promise<ContextQueryResult> {
  const matcher = buildExactMatcher(input.mode, input.rawQuery);
  if (!matcher) {
    // 正则非法：确定性空结果，绝不把异常抛给工具调用方。
    return { items: [], total: 0, usedVectors: false };
  }

  // dirtyOverlays 在两条路径里都优先参与：未保存内容才是用户真正在问的代码。
  const overlayItems = collectOverlayMatches(input, matcher);

  const indexUsable = input.deps.indexReady !== false && storeHasChunks(input.store);
  // 索引可用的前提是「能用它收窄候选」。短字面量（<3 字符）或正则里提不出 3+ 字符词元时，
  // trigram/FTS 给不出候选——此时直接查索引只会返回空，把「索引帮不上」误报成「代码里没有」。
  // 这种情况退回有界扫盘并标 indexMiss，保证精确检索在短查询上仍然可信。
  if (indexUsable && exactProbeCount(input.mode, input.rawQuery) > 0) {
    const items = collectIndexMatches(input, matcher);
    return finalizeExactResult([...items, ...overlayItems], input.limit, false);
  }

  const scanned = await scanWorkspaceForMatches(input, matcher);
  return finalizeExactResult([...scanned, ...overlayItems], input.limit, true);
}

/** 与 `collectExactCandidateChunkIds` 同一套探针规则；只回答「索引能否参与」。 */
function exactProbeCount(mode: "literal" | "regex", rawQuery: string): number {
  if (mode === "literal") {
    return extractTrigramProbes(rawQuery).length;
  }
  return tokenizeQuery(rawQuery).filter((token) => /^[A-Za-z0-9_]{3,}$/u.test(token)).slice(0, 6)
    .length;
}

function buildExactMatcher(mode: "literal" | "regex", rawQuery: string): ExactMatcher | null {
  if (mode === "literal") {
    const needle = rawQuery;
    return {
      findMatchOffsets(text: string): number[] {
        if (!needle) return [];
        const offsets: number[] = [];
        let from = 0;
        while (offsets.length < MAX_EXACT_OFFSETS_PER_TEXT) {
          const index = text.indexOf(needle, from);
          if (index < 0) break;
          offsets.push(index);
          from = index + Math.max(1, needle.length);
        }
        return offsets;
      },
    };
  }
  if (
    rawQuery.length > MAX_REGEX_PATTERN_CHARS ||
    NESTED_QUANTIFIER_PATTERN.test(rawQuery) ||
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
    findMatchOffsets(text: string): number[] {
      const offsets: number[] = [];
      regex.lastIndex = 0;
      let guard = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null && guard < MAX_EXACT_OFFSETS_PER_TEXT) {
        guard += 1;
        offsets.push(match.index);
        // 零宽匹配不会推进 lastIndex，手动前进一格避免死循环。
        if (match[0].length === 0) regex.lastIndex += 1;
      }
      regex.lastIndex = 0;
      return offsets;
    },
  };
}

function collectOverlayMatches(input: ExactQueryInput, matcher: ExactMatcher): ContextQueryItem[] {
  const items: ContextQueryItem[] = [];
  for (const [filePath, content] of input.overlayByPath) {
    const offsets = matcher.findMatchOffsets(content);
    if (offsets.length === 0) continue;
    const lines = mapOffsetsToLines(content, offsets);
    if (lines.length === 0) continue;
    const startLine = lines[0]!;
    const endLine = Math.min(lines[lines.length - 1]!, startLine + MAX_SNIPPET_LINES - 1);
    items.push({
      filePath,
      startLine,
      endLine,
      snippet: snippetForLines(content, lines),
      score: lines.length + 0.5,
      matchReasons: [input.mode, "dirty_overlay"],
      isDirtyOverlay: true,
    });
  }
  return items;
}

function collectIndexMatches(input: ExactQueryInput, matcher: ExactMatcher): ContextQueryItem[] {
  const chunkIds = collectExactCandidateChunkIds(input.store, input.mode, input.rawQuery);
  if (chunkIds.length === 0) return [];
  const chunks = loadChunksByIds(input.store, chunkIds);
  const items: ContextQueryItem[] = [];
  for (const chunk of chunks.values()) {
    if (input.overlayByPath.has(chunk.filePath)) continue;
    const offsets = matcher.findMatchOffsets(chunk.content);
    if (offsets.length === 0) continue;
    const lines = mapOffsetsToLines(chunk.content, offsets);
    if (lines.length === 0) continue;
    const startLine = chunk.startLine + lines[0]! - 1;
    const endLine = Math.min(
      chunk.startLine + lines[lines.length - 1]! - 1,
      startLine + MAX_SNIPPET_LINES - 1,
    );
    items.push({
      filePath: chunk.filePath,
      ...(chunk.symbolName ? { symbolName: chunk.symbolName } : {}),
      ...(isContextSymbolKind(chunk.kind) ? { kind: chunk.kind } : {}),
      startLine,
      endLine,
      ...(chunk.signature ? { signature: chunk.signature } : {}),
      snippet: snippetForLines(chunk.content, lines),
      score: lines.length,
      matchReasons: [input.mode],
    });
  }
  return items;
}

/**
 * 索引候选：trigram 精确子串优先，FTS 词项兜底。
 * 候选永远要回到原文验证——FTS tokenizer 会拆词/折叠，不能直接当命中。
 */
function collectExactCandidateChunkIds(
  store: ContextSqliteStore,
  mode: "literal" | "regex",
  rawQuery: string,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id) && ids.length < MAX_EXACT_CANDIDATE_CHUNKS) {
      seen.add(id);
      ids.push(id);
    }
  };

  const probes =
    mode === "literal"
      ? extractTrigramProbes(rawQuery)
      : tokenizeQuery(rawQuery)
          .filter((token) => /^[A-Za-z0-9_]{3,}$/u.test(token))
          .slice(0, 6)
          .map((token) => `"${token}"`);
  for (const probe of probes) {
    for (const id of queryTrigramChunks(store, probe, 60)) add(id);
  }

  const matchExpr = buildFtsOrMatchQuery(tokenizeQuery(rawQuery));
  if (matchExpr) {
    for (const hit of queryFtsChunks(store, matchExpr, 120)) add(hit.chunkId);
  }
  return ids;
}

/**
 * 有界扫盘：索引缺席/未就绪时的真相来源。
 *
 * 约束与建库扫描完全一致（黑名单目录、.gitignore/.zcodeignore、单文件字节上限），
 * 外加 20k 文件硬上限与提前收敛，避免一次精确检索把整个仓库读成 IO 风暴。
 */
async function scanWorkspaceForMatches(
  input: ExactQueryInput,
  matcher: ExactMatcher,
): Promise<ContextQueryItem[]> {
  const maxFiles = Math.min(
    MAX_EXACT_SCAN_FILES,
    Math.max(1, Math.floor(input.deps.maxScanFiles ?? MAX_EXACT_SCAN_FILES)),
  );
  const maxFileBytes = Math.max(
    1024,
    Math.floor(input.deps.maxFileBytes ?? DEFAULT_EXACT_MAX_FILE_BYTES),
  );
  let scan;
  try {
    scan = await scanWorkspace({
      workspacePath: input.queryInput.workspacePath,
      maxFiles,
      extraIgnore: input.deps.extraIgnore ?? [],
      logger: input.deps.logger,
    });
  } catch (error) {
    input.deps.logger.debug("context-engine: literal/regex workspace scan failed", error);
    return [];
  }

  const items: ContextQueryItem[] = [];
  const itemCap = Math.max(40, input.limit * 6);
  await mapLimit(scan.files, EXACT_SCAN_CONCURRENCY, async (file) => {
    if (items.length >= itemCap) return null;
    if (input.overlayByPath.has(file.path)) return null;
    try {
      const absolutePath = join(input.queryInput.workspacePath, file.path);
      const info = await stat(absolutePath);
      if (!info.isFile() || info.size === 0 || info.size > maxFileBytes) return null;
      const content = (await readFile(absolutePath, "utf8")).replace(/^\uFEFF/u, "");
      if (!content || content.includes("\u0000")) return null;
      const offsets = matcher.findMatchOffsets(content);
      if (offsets.length === 0) return null;
      const lines = mapOffsetsToLines(content, offsets);
      if (lines.length === 0) return null;
      const startLine = lines[0]!;
      const endLine = Math.min(lines[lines.length - 1]!, startLine + MAX_SNIPPET_LINES - 1);
      items.push({
        filePath: file.path,
        startLine,
        endLine,
        snippet: snippetForLines(content, lines),
        score: lines.length,
        matchReasons: [input.mode],
      });
    } catch {
      // 不可读/已删除文件跳过：扫盘是 best-effort，绝不因单文件失败中断整次检索。
      return null;
    }
    return null;
  });
  return items.slice(0, itemCap);
}

function finalizeExactResult(
  rawItems: readonly ContextQueryItem[],
  limit: number,
  indexMiss: boolean,
): ContextQueryResult {
  const sorted = [...rawItems].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.filePath !== b.filePath) return a.filePath < b.filePath ? -1 : 1;
    return a.startLine - b.startLine;
  });
  const items = selectNonOverlappingItems(sorted, Math.min(MAX_EXACT_ITEMS, limit));
  return {
    items,
    total: items.length,
    usedVectors: false,
    ...(indexMiss ? { indexMiss: true } : {}),
  };
}

/** 字符偏移 → 1-based 行号；偏移升序，单次扫描换行符。 */
function mapOffsetsToLines(text: string, offsets: readonly number[]): number[] {
  if (offsets.length === 0) return [];
  const lines: number[] = [];
  let line = 1;
  let cursor = 0;
  for (const offset of offsets) {
    for (; cursor < offset && cursor < text.length; cursor += 1) {
      if (text.charCodeAt(cursor) === 10) line += 1;
    }
    lines.push(line);
  }
  return lines;
}

function snippetForLines(text: string, lines: readonly number[]): string {
  const allLines = text.split(/\r?\n/u);
  const first = Math.max(1, (lines[0] ?? 1) - 2);
  const last = Math.min(allLines.length, (lines[lines.length - 1] ?? first) + 2);
  return clampSnippet(allLines.slice(first - 1, last).join("\n"));
}

function storeHasChunks(store: ContextSqliteStore): boolean {
  try {
    return Boolean(store.db.prepare("SELECT 1 FROM chunks LIMIT 1").get());
  } catch {
    return false;
  }
}
