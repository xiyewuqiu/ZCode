import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type {
  ContextChunk,
  ContextEngineLogger,
  ContextSymbol,
} from "./contract.js";
import {
  isBlacklistedDirectory,
  isBlacklistedFile,
  type ContextLanguage,
} from "./languages.js";
import { buildFileChunks } from "./chunker.js";
import {
  extractSymbols,
  type ExtractedReferenceDraft,
  type ExtractedSymbolDraft,
} from "./extract/index.js";
import type { ScannedFile } from "./scanner.js";
import type { UpsertFilePayload } from "./sqliteStore.js";
import { countSourceTokens } from "./tokenizer.js";
import { toWorkspaceRelative } from "./paths.js";
import { withSyntaxTree } from "./treeSitter.js";

const READ_CHUNK_BYTES = 64 * 1024;

type FileStat = Stats;

type ContainedPathInspection =
  | { kind: "ok"; resolvedPath: string; info: FileStat }
  | { kind: "missing" }
  | { kind: "symlink" }
  | { kind: "not-file" }
  | { kind: "outside" }
  | { kind: "error"; error: unknown };

type BoundedReadResult =
  | { kind: "ok"; buffer: Buffer }
  | { kind: "error"; error: unknown };

export interface FileProcessOutcome {
  status: "updated" | "unchanged" | "hash_matched_mtime" | "deleted" | "failed";
  filePath: string;
  references: ExtractedReferenceDraft[];
  mtimeMs?: number;
  payload?: UpsertFilePayload;
  /** 解析/切片异常与缺少 grammar 的正常文本降级分开计数。 */
  failureReason?: "outside_workspace" | "stat_failed" | "read_failed" | "parse_failed";
}

/**
 * 单文件增量解析单元：执行 mtime/size → sha256 三级快筛与 Tree-sitter cAST 切片，
 * 从主索引协调器拆出以保持职责清晰与单文件体积受控。
 */
export async function processWorkspaceFile(input: {
  workspacePath: string;
  entry: ScannedFile;
  prev:
    | {
        mtimeMs: number;
        size: number;
        sha256: string;
        language?: ContextLanguage | null;
        textOnly?: boolean;
      }
    | undefined;
  maxFileBytes: number;
  /** 明确的写入通知可能保留 mtime 和大小，仍须校验内容哈希。 */
  verifyContent?: boolean;
  logger: ContextEngineLogger;
}): Promise<FileProcessOutcome> {
  const { workspacePath, entry, prev, maxFileBytes, logger } = input;
  const filePath = toWorkspaceRelative(workspacePath, entry.path);
  if (!filePath) {
    // 定向变更只能落在当前 workspace 内；越界输入不能借助 join() 逃出边界，也不能
    // 以 deleted 处理，否则会误删索引中同名的合法文件。
    logger.warn(`context-engine: refusing out-of-workspace file ${entry.path}`);
    return {
      status: "failed",
      filePath: entry.path,
      references: [],
      failureReason: "outside_workspace",
    };
  }
  if (isExplicitlyExcludedPath(filePath)) {
    // watcher 事件不一定经过全量 scanner；这里再守一次硬黑名单，避免 node_modules/dist
    // 等明确忽略范围通过定向增量偷偷进入索引。已有同路径记录按策略移除，新路径则无操作。
    return { status: "deleted", filePath, references: [] };
  }

  const inspected = await inspectContainedPath(workspacePath, filePath);
  if (inspected.kind === "missing" || inspected.kind === "not-file" || inspected.kind === "symlink") {
    // 扫描器不跟随软链；定向 watcher 事件也必须遵守同一边界，避免把旧索引误当成可读新文件。
    return { status: "deleted", filePath, references: [] };
  }
  if (inspected.kind === "outside") {
    logger.warn(`context-engine: refusing physically out-of-workspace file ${entry.path}`);
    return {
      status: "failed",
      filePath,
      references: [],
      failureReason: "outside_workspace",
    };
  }
  if (inspected.kind === "error") {
    logger.warn(`context-engine: cannot stat ${filePath}; preserving indexed data`, inspected.error);
    return { status: "failed", filePath, references: [], failureReason: "stat_failed" };
  }

  const { mtimeMs, size } = inspected.info;
  // 降级文件（有 grammar 但上次 AST 解析失败）必须重新尝试：
  // 首次解析失败会记 text_only=1，若此后一直按 mtime/hash 跳过，
  // 这份文件就永远没有符号（历史库里实测有 146 个 TS 文件被这样“焊死”）。
  // 只对同一语言生效，避免旧路径元数据与当前文件类型不一致时错误跳过。
  const degraded = Boolean(
    prev && prev.textOnly === true && prev.language && prev.language === entry.language,
  );
  const sameKind = Boolean(
    prev &&
      prev.language === entry.language &&
      prev.textOnly !== undefined &&
      prev.textOnly === entry.textOnly,
  );
  if (Number.isNaN(maxFileBytes) || maxFileBytes < 0) {
    throw new RangeError("context-engine: invalid maximum file size");
  }
  if (size > maxFileBytes) {
    return { status: "deleted", filePath, references: [] };
  }
  // SQLite 用 REAL 存完整 mtime；亚毫秒差异也必须验哈希，不能把相邻两次保存合并成一次。
  const sameStat = prev && prev.size === size && prev.mtimeMs === mtimeMs;
  if (!input.verifyContent && !degraded && sameKind && sameStat) {
    return { status: "unchanged", filePath, references: [] };
  }

  const readResult = await readBoundedFile(inspected.resolvedPath, inspected.info);
  if (readResult.kind === "error") {
    // 路径刚确认存在，此后的 ENOENT 也可能是原子替换的中间态，不是删除凭据。
    logger.warn(`context-engine: cannot read ${filePath}; preserving indexed data`, readResult.error);
    return { status: "failed", filePath, references: [], failureReason: "read_failed" };
  }

  const buffer = readResult.buffer;
  // 空文件是有效的源码文件，必须保留 files 行（即使没有 chunk）。
  if (looksBinary(buffer)) {
    return { status: "deleted", filePath, references: [] };
  }

  const sha256 = createHash("sha256").update(buffer).digest("hex");
  if (!degraded && prev && sameKind && prev.sha256 === sha256) {
    if (sameStat) return { status: "unchanged", filePath, references: [] };
    return { status: "hash_matched_mtime", filePath, references: [], mtimeMs };
  }

  let source = buffer.toString("utf8");
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const language = entry.language;
  let totalTokens: number;
  let symbols: ContextSymbol[] = [];
  let imports: string[] = [];
  let references: ExtractedReferenceDraft[] = [];
  let chunks: ContextChunk[] = [];
  let astFailed = false;

  try {
    totalTokens = countSourceTokens(source).total;
    if (language) {
      const parsed = await parseAstAndChunks(filePath, language, source, logger);
      if (parsed) {
        ({ symbols, imports, references, chunks } = parsed);
      } else {
        // grammar 不可用或 parser 没有生成树时才允许降级，保留 language 供计数和下轮重试。
        astFailed = true;
      }
    }
    if (chunks.length === 0) {
      chunks = buildFileChunks({ filePath, language: null, root: null, source, symbols });
    }
  } catch (error) {
    // 单文件提取/切片异常不能覆盖旧符号，也不能让并发批次中其他可读文件丢失结果。
    logger.warn(`context-engine: cannot process ${filePath}; preserving indexed data`, error);
    return { status: "failed", filePath, references: [], failureReason: "parse_failed" };
  }

  return {
    status: "updated",
    filePath,
    references,
    payload: {
      meta: {
        filePath,
        language,
        textOnly: entry.textOnly || astFailed,
        mtimeMs,
        size,
        sha256,
        totalTokens,
        imports,
        updatedAt: Date.now(),
      },
      symbols,
      chunks,
    },
  };
}

async function inspectContainedPath(
  workspacePath: string,
  filePath: string,
): Promise<ContainedPathInspection> {
  const segments = filePath.split("/").filter(Boolean);
  if (segments.length === 0) return { kind: "outside" };

  let currentPath = workspacePath;
  let info: FileStat | undefined;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = join(currentPath, segments[index] ?? "");
    try {
      info = await lstat(currentPath);
    } catch (error) {
      if (isMissingPathError(error)) {
        // 只有工作区仍可用时才确认相对路径消失，避免挂载丢失导致整批旧行被删除。
        try {
          if ((await stat(workspacePath)).isDirectory()) return { kind: "missing" };
        } catch (rootError) {
          return { kind: "error", error: rootError };
        }
      }
      return { kind: "error", error };
    }
    if (info.isSymbolicLink()) {
      return { kind: "symlink" };
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      return { kind: "not-file" };
    }
  }

  if (!info?.isFile()) return { kind: "not-file" };

  let resolvedRoot: string;
  let resolvedFile: string;
  try {
    // 词法相对路径只能挡住 `..`；realpath 再挡一层父目录竞态或重解析后的越界。
    [resolvedRoot, resolvedFile] = await Promise.all([
      realpath(workspacePath),
      realpath(currentPath),
    ]);
  } catch (error) {
    // lstat 已确认存在，解析物理路径期间失效属于不稳定快照。
    return { kind: "error", error };
  }
  if (!isPathInside(resolvedRoot, resolvedFile)) {
    return { kind: "outside" };
  }
  return {
    kind: "ok",
    resolvedPath: resolvedFile,
    info,
  };
}

function sameFileVersion(expected: FileStat, current: FileStat): boolean {
  return current.isFile() && current.dev === expected.dev && current.ino === expected.ino &&
    current.size === expected.size && current.mtimeMs === expected.mtimeMs && current.ctimeMs === expected.ctimeMs;
}

async function readBoundedFile(physicalPath: string, expected: FileStat): Promise<BoundedReadResult> {
  try {
    const handle = await open(physicalPath, "r");
    try {
      // 先核验打开的是同一文件；按已通过大小限制的快照多读一个字节，连空文件也要检查增长。
      if (!sameFileVersion(expected, await handle.stat())) throw new Error("file changed before reading");
      const chunks: Buffer[] = [];
      let total = 0;
      while (total <= expected.size) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, expected.size - total + 1));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
        if (bytesRead === 0) break;
        total += bytesRead;
        chunks.push(chunk.subarray(0, bytesRead));
      }
      // 只比最终长度会接受同长度改写；只复查句柄则看不到原子替换后路径已指向另一文件。
      if (total !== expected.size || !sameFileVersion(expected, await lstat(physicalPath))) {
        throw new Error("file changed while reading");
      }
      return { kind: "ok", buffer: Buffer.concat(chunks, total) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { kind: "error", error };
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return Boolean(
    child &&
      !isAbsolute(child) &&
      child !== ".." &&
      !child.startsWith(`..${sep}`) &&
      !child.startsWith("../") &&
      !child.startsWith("..\\"),
  );
}

export async function readGoModulePath(workspacePath: string): Promise<string | null> {
  try {
    const content = await readFile(join(workspacePath, "go.mod"), "utf8");
    const match = /^\s*module\s+(\S+)/mu.exec(content);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function parseAstAndChunks(
  filePath: string,
  language: ContextLanguage,
  source: string,
  logger: ContextEngineLogger,
) {
  return withSyntaxTree(
    language,
    source,
    (root) => {
      const ext = extractSymbols(language, root, source);
      const symbols = toContextSymbols(filePath, ext.symbols);
      const chunks = buildFileChunks({ filePath, language, root, source, symbols });
      return { symbols, imports: ext.imports, references: ext.references, chunks };
    },
    logger,
  );
}

function toContextSymbols(
  filePath: string,
  drafts: readonly ExtractedSymbolDraft[],
): ContextSymbol[] {
  const symbols: ContextSymbol[] = [];
  const seen = new Set<string>();
  for (const draft of drafts) {
    const id = `${filePath}#${draft.kind}:${draft.name}:${draft.startLine}`;
    if (seen.has(id)) continue;
    seen.add(id);
    symbols.push({
      id,
      name: draft.name,
      kind: draft.kind,
      filePath,
      startLine: draft.startLine,
      endLine: draft.endLine,
      ...(draft.docStartLine !== undefined ? { docStartLine: draft.docStartLine } : {}),
      signature: draft.signature,
      exported: draft.exported,
      ...(draft.containerName ? { containerName: draft.containerName } : {}),
    });
  }
  return symbols;
}

function isExplicitlyExcludedPath(filePath: string): boolean {
  const parts = filePath.split("/");
  const fileName = parts.pop() ?? "";
  return isBlacklistedFile(fileName) || parts.some((part) => isBlacklistedDirectory(part));
}

function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}
