// ============================================================
// Context Tools - shared handler helpers
// ============================================================

import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import {
  CoreErrorType,
  GET_REPO_MAP_TOOL_NAME,
  READ_SYMBOL_SLICE_TOOL_NAME,
  SEARCH_GIT_LINEAGE_TOOL_NAME,
  dropTrailingHighSurrogate,
  isCoreError,
  isFileSystemPortError,
  type ContextSymbolHit,
  type FileSystemPort,
  type TraceContext,
} from "@zcode/contracts";
import type { ContextEngine, ContextQueryItem, ContextQueryResult } from "@zcode/context-engine";
import type { PromptEnhanceIndexStatus } from "@zcode/shared";
import {
  classifyPromptEnhanceIndexStatus,
  formatPromptEnhanceIndexFallback,
  getContextEngine,
  isContextIndexDisabledError,
} from "../../context-engine/index.js";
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

/**
 * 工具结构化返回协议已经冻结，状态不能偷偷加字段；用结果对象作弱键只影响模型可见
 * 文本投影，不改变 executor 校验、持久化或下游消费的 JSON 形状。
 */
type ContextToolModelMetadata = Pick<ContextQueryResult, "usedVectors" | "usedRerank"> & {
  indexStatus?: PromptEnhanceIndexStatus;
};
const contextToolModelMetadata = new WeakMap<object, ContextToolModelMetadata>();

export function getContextToolModelMetadata(output: unknown): Readonly<ContextToolModelMetadata> | undefined {
  // 直调和延迟调用的执行器都传入 handler 原对象。不能用 Zod 解析生成的副本取回本次查询的元数据。
  if (typeof output !== "object" || output === null) return undefined;
  return contextToolModelMetadata.get(output);
}

export function recordContextToolQueryUsage(output: object, result: ContextQueryResult): void {
  // 启用模型不等于本次实际使用。仅保留引擎明确报告的标志，不从配置或命中数反推。
  const metadata: ContextToolModelMetadata = contextToolModelMetadata.get(output) ?? {};
  if (result.usedVectors !== undefined) metadata.usedVectors = result.usedVectors;
  if (result.usedRerank !== undefined) metadata.usedRerank = result.usedRerank;
  contextToolModelMetadata.set(output, metadata);
}

export function recordContextToolIndexStatus(
  output: unknown,
  engine: Pick<ContextEngine, "getStatus">,
  workspacePath: string,
): void {
  if (typeof output !== "object" || output === null) return;
  let status: PromptEnhanceIndexStatus | undefined;
  try {
    status = classifyPromptEnhanceIndexStatus(engine.getStatus(workspacePath));
  } catch (error) {
    // 查询后读状态也可能撞上开关切换；显式关闭和无法读状态都不能误报为 ready。
    status = isContextIndexDisabledError(error) ? "index_disabled" : "unavailable";
  }
  if (status) {
    contextToolModelMetadata.set(output, { ...contextToolModelMetadata.get(output), indexStatus: status });
  }
}

export function getContextToolIndexStatus(output: unknown): PromptEnhanceIndexStatus | undefined {
  return getContextToolModelMetadata(output)?.indexStatus;
}

// embedded 分支下文件搜索由 Bash 接管；白名单仍可禁用 Bash，不能无条件推荐任何入口。
const EMBEDDED_FILE_FALLBACK =
  "If Glob/Grep are absent and Bash is exposed, use `find`/`grep` via Bash this turn.";

export function formatContextToolIndexFallback(status: PromptEnhanceIndexStatus): string {
  return `${formatPromptEnhanceIndexFallback(status)} ${EMBEDDED_FILE_FALLBACK}`;
}

export interface ResolvedWorkspaceFile {
  absolutePath: string;
  relativePath: string;
}

// 直调与延迟发现都投影同一份工具描述；embedded 分支没有 Glob/Grep，不能把它们写成必备工具。
const SLICE_FALLBACK =
  "If available, use read_symbol_slice for a known file and line range even without an index; otherwise mark facts unverified.";
export const CONTEXT_FILE_FALLBACK =
  `In this same turn, only if exposed, use Glob → Grep → Read (known files: Read directly). ${EMBEDDED_FILE_FALLBACK} ${SLICE_FALLBACK}`;
export const CONTEXT_INDEX_FALLBACK_DESCRIPTION =
  `- On index_disabled, building, partial, unavailable or empty, treat hits only as leads. Do not poll, retry, request activation or defer. ${CONTEXT_FILE_FALLBACK}`;

export function contextIndexDisabledMessage(toolName: string, fallbackTools: string): string {
  // 保持单行错误和设置入口，但不把启用索引当成继续本轮的前置条件。
  return `${toolName} skipped: the code index is OFF for this workspace. Skip index queries this turn. You can manage it in Settings → Context Engine, or, if exposed this turn, use ${fallbackTools} (Glob → Grep → Read when all are available; Read known files directly). ${EMBEDDED_FILE_FALLBACK} ${SLICE_FALLBACK}`;
}

function contextQueryUnavailable(toolName: string): string {
  return toolName === SEARCH_GIT_LINEAGE_TOOL_NAME
    ? `Git history is unverified. Do not poll or retry. ${CONTEXT_FILE_FALLBACK}`
    : formatContextToolIndexFallback("unavailable");
}

// 超时由 executor 先于 handler 结算；不能等迟到的 catch 补提示，也不能把主动取消当作索引故障。
export function contextToolTimeoutNote(toolName: string) {
  return (error: unknown): string | undefined =>
    isCoreError(error) && error.type === CoreErrorType.ToolTimeout
      ? contextQueryUnavailable(toolName)
      : undefined;
}

export function formatContextToolInvalidResult(toolName: string, output: unknown): string {
  // 直接使用 handler + formatter 的调用方不经过 executor 的失败分支，不能丢掉具体错误和回退指引。
  if (isToolHandlerFailureValue(output)) return output.message;
  const fallback = toolName === READ_SYMBOL_SLICE_TOOL_NAME
    ? "The requested lines are unverified."
    : contextQueryUnavailable(toolName);
  return `${toolName} returned an invalid result. ${fallback}`;
}

/** 四个查询共用准入和失败投影；切片不依赖引擎，不能在此处顺手开库。 */
export function getContextToolEngine(
  toolName: string,
  context: ToolExecutionContext,
): ContextEngine | ToolHandlerFailure {
  try {
    return getContextEngine(context);
  } catch (error) {
    return contextIndexFailure(toolName, error, "start");
  }
}

export function contextIndexFailure(
  toolName: string,
  error: unknown,
  stage: "start" | "query",
): ToolHandlerFailure {
  if (isContextIndexDisabledError(error)) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.ENGINE_UNAVAILABLE,
      "context_tool_index_disabled",
      contextIndexDisabledMessage(toolName, toolName === GET_REPO_MAP_TOOL_NAME ? "Glob/Read" : "Grep/Read"),
    );
  }

  // 查询和状态失败不回显底层的 SQL、请求正文或内部重试指令。稳定错误码保留给诊断。
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const detail = typeof code === "string" && /^[\w.-]{1,64}$/u.test(code) ? ` (${code})` : "";
  if (stage === "query" && toolName === SEARCH_GIT_LINEAGE_TOOL_NAME) {
    // 历史通道失败不代表代码索引不可用，不能附加工作区索引的降级状态。
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.LINEAGE_UNAVAILABLE,
      "context_tool_lineage_unavailable",
      `${toolName} could not read the Git history index${detail}. ${contextQueryUnavailable(toolName)}`,
    );
  }
  const action = stage === "start" ? "could not start" : "failed to query";
  return contextToolFailure(
    CONTEXT_TOOL_FAILURE_CODE.ENGINE_UNAVAILABLE,
    "context_tool_engine_unavailable",
    `${toolName} ${action} the workspace index${detail}. ${formatContextToolIndexFallback("unavailable")}`,
  );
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

  if (!context.workspaceRoot.trim() || filePath.includes("\0")) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.INVALID_INPUT,
      "context_tool_invalid_path",
      "A workspace root and a valid file_path are required.",
    );
  }
  // 只用 trim 判空。真实路径两端的空格也是文件名，不能去掉后悄悄读取另一个文件。
  const workspaceRoot = resolve(context.workspaceRoot);
  const absolutePath = resolve(workspaceRoot, filePath);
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
  const normalized = filePath.replace(/\\/g, "/");
  // 路径先投影成模型会看到的 POSIX 形式，再判断是否能交给切片；不能把反斜线根路径投影成绝对路径。
  return (
    normalized.trim().length > 0 &&
    !normalized.includes("\0") &&
    !win32.isAbsolute(normalized) &&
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
  const { startLine, endLine } = item;
  // 伪造第 1 行会让模型引用错误位置；越界候选应被过滤并计入工具的 truncated。
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
    return undefined;
  }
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
  // 省略号也要计入预算，否则满 12 行时会多出第 13 行，超长片段还会出现两个截断标记。
  return truncateText(lines.length > SNIPPET_MAX_LINES ? `${byLines}…` : byLines, SNIPPET_MAX_CHARS);
}

export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${dropTrailingHighSurrogate(value.slice(0, Math.max(0, maxChars - 1)))}…`;
}

// 查询原文可以包含引号、换行乃至标签；仅在模型文本投影转义，严格 JSON 输出仍保留原值。
export function contextToolAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;");
}

export function createTraceContext(context: ToolExecutionContext): TraceContext {
  // executor 已提供完整链路；手工重建会丢 rootSessionId、queryId 和工具调用属性。
  if (context.traceContext) return context.traceContext;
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
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const failure = value as Partial<ToolHandlerFailure>;
  return failure.result === false && Number.isFinite(failure.errorCode) && typeof failure.message === "string";
}
