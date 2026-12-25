// ============================================================
// Context Tools - shared handler helpers
// ============================================================

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  dropTrailingHighSurrogate,
  isFileSystemPortError,
  type ContextSymbolHit,
  type FileSystemPort,
  type TraceContext,
} from "@zcode/contracts";
import type { ContextQueryItem } from "@zcode/context-engine";
import type { ToolExecutionContext, ToolHandlerFailure } from "../types.js";

/** executor 把数值错误码投影成 `code: "N"`；message 前缀才是稳定判别键。 */
export const CONTEXT_TOOL_FAILURE_CODE = {
  INVALID_INPUT: 40,
  PATH_OUTSIDE_WORKSPACE: 41,
  FILE_READ_FAILED: 42,
  ENGINE_UNAVAILABLE: 43,
  LINEAGE_UNAVAILABLE: 44,
} as const;

const SNIPPET_MAX_LINES = 12;
const SNIPPET_MAX_CHARS = 1_200;
const SIGNATURE_MAX_CHARS = 240;

export interface ResolvedWorkspaceFile {
  absolutePath: string;
  relativePath: string;
}

/**
 * 索引未启用时的固定一行提示（v3 M4：默认关闭）。
 *
 * 刻意写成「跳过 + 去哪开 + 现在用什么」三段：模型不需要知道索引根/开关文件，
 * 也不需要重试——重试只会再拿一次同样的错误。`fallbackTools` 由调用方给出，
 * 保证提示里建议的工具确实是当前 turn 可用的那两个。
 */
export function contextIndexDisabledMessage(toolName: string, fallbackTools: string): string {
  return `${toolName} skipped: the code index is OFF for this workspace. Enable it in Settings → Context Engine, or use ${fallbackTools} for this turn.`;
}

export function contextToolFailure(
  errorCode: number,
  code: string,
  message: string,
): ToolHandlerFailure {
  return { result: false, errorCode, message: `${code}: ${message}` };
}

/**
 * 把工具入参解析成工作区内的绝对路径。
 * 相对路径按 workspaceRoot 解析（与 context-engine 返回的路径一致），
 * 不允许任何形式的 `..` 逃逸；符号链接本身不在这里校验。
 */
export function resolveWorkspaceFile(
  filePath: string,
  context: Pick<ToolExecutionContext, "workspaceRoot">,
): ResolvedWorkspaceFile | ToolHandlerFailure {
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.INVALID_INPUT,
      "context_tool_invalid_path",
      "file_path must not be empty.",
    );
  }

  const workspaceRoot = resolve(context.workspaceRoot);
  const absolutePath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspaceRoot, trimmed);
  const relativePath = relative(workspaceRoot, absolutePath);
  if (relativePath.length === 0) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.PATH_OUTSIDE_WORKSPACE,
      "context_tool_path_not_file",
      `file_path must name a file inside the workspace, not the workspace root: ${filePath}`,
    );
  }
  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.PATH_OUTSIDE_WORKSPACE,
      "context_tool_path_outside_workspace",
      `file_path must stay inside the workspace (${workspaceRoot}): ${filePath}`,
    );
  }

  return {
    absolutePath,
    relativePath: relativePath.split(sep).join("/"),
  };
}

/** engine 结果里的路径已经是 workspace 相对 POSIX 路径；只接受不会逃逸工作区的那一种。 */
export function isSafeWorkspaceRelativePath(filePath: string): boolean {
  if (filePath.length === 0 || isAbsolute(filePath)) {
    return false;
  }
  const normalized = filePath.replace(/\\/g, "/");
  return (
    normalized !== "." &&
    normalized !== ".." &&
    !normalized.startsWith("../") &&
    !normalized.endsWith("/..") &&
    !normalized.includes("/../")
  );
}

export function toWorkspaceAbsolutePath(workspaceRoot: string, relativePath: string): string {
  return resolve(workspaceRoot, relativePath);
}

/** engine hit -> 模型可见紧凑命中；跳过越界行号，避免把不可读的范围交给模型。 */
export function toContextSymbolHit(item: ContextQueryItem): ContextSymbolHit | undefined {
  if (!isSafeWorkspaceRelativePath(item.filePath)) {
    return undefined;
  }
  const startLine = Math.max(1, Math.floor(item.startLine));
  const endLine = Math.max(startLine, Math.floor(item.endLine));
  const signature = item.signature?.trim();
  return {
    file_path: item.filePath.replace(/\\/g, "/"),
    ...(item.symbolName ? { symbol: item.symbolName } : {}),
    ...(item.kind ? { kind: item.kind } : {}),
    start_line: startLine,
    end_line: endLine,
    ...(signature && signature.length > 0
      ? { signature: truncateText(signature, SIGNATURE_MAX_CHARS) }
      : {}),
    snippet: shortenSnippet(item.snippet),
  };
}

export function shortenSnippet(snippet: string): string {
  const lines = snippet.split(/\r?\n/);
  const byLines = lines.slice(0, SNIPPET_MAX_LINES).join("\n");
  const shortened = truncateText(byLines, SNIPPET_MAX_CHARS);
  return lines.length > SNIPPET_MAX_LINES || shortened.length < byLines.length
    ? `${shortened}\n…`
    : shortened;
}

export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${dropTrailingHighSurrogate(value.slice(0, Math.max(0, maxChars - 1)))}…`;
}

export function createTraceContext(context: ToolExecutionContext): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
  } as unknown as TraceContext;
}

export interface ReadWorkspaceTextResult {
  content: string;
  sizeBytes: number;
  truncated: boolean;
}

/**
 * 通过 FileSystemPort 读文本文件；超出 maxBytes 的文件按“读不到”处理并给出可操作提示。
 * 不把 adapter 的原始错误抛给模型。
 */
export async function readWorkspaceText(
  fileSystemPort: FileSystemPort,
  absolutePath: string,
  context: ToolExecutionContext,
  maxBytes: number,
): Promise<ReadWorkspaceTextResult | ToolHandlerFailure> {
  try {
    const read = await fileSystemPort.readTextFile(
      {
        path: absolutePath,
        maxBytes,
        trace: createTraceContext(context),
      },
      { signal: context.abortSignal },
    );
    return {
      content: read.content,
      sizeBytes: read.sizeBytes,
      truncated: read.truncated,
    };
  } catch (error) {
    if (isFileSystemPortError(error)) {
      if (error.code === "too_large") {
        return contextToolFailure(
          CONTEXT_TOOL_FAILURE_CODE.FILE_READ_FAILED,
          "context_tool_file_too_large",
          `File is larger than the ${Math.floor(maxBytes / 1024)} KiB read limit for this tool: ${absolutePath}. Narrow the search with search_symbols, then read a symbol slice.`,
        );
      }
      if (error.code === "cancelled") {
        throw error;
      }
      return contextToolFailure(
        CONTEXT_TOOL_FAILURE_CODE.FILE_READ_FAILED,
        "context_tool_file_read_failed",
        `Cannot read ${absolutePath}: ${error.message}`,
      );
    }
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.FILE_READ_FAILED,
      "context_tool_file_read_failed",
      `Cannot read ${absolutePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function isToolHandlerFailureValue(value: unknown): value is ToolHandlerFailure {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { result?: unknown }).result === false &&
    typeof (value as { message?: unknown }).message === "string"
  );
}
