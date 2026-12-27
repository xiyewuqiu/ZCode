import { isAbsolute, join, resolve } from "node:path";
import { traceContextToLogContext, type TraceContext } from "@zcode/contracts";
import type { ReadFileStateEntry, ReadFileStateMap } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { runtimeCompactMessages } from "./compact-selection.js";
import { normalizedInstructionSources } from "../../context/sections/request-user-context.js";
import { estimateTokens } from "../../context/utils.js";
import { MEMORY_INDEX_FILE_NAME } from "../../memory/index-content.js";
import {
  formatReadTextToolResult,
  readFileForCompactRestore,
  type PostCompactFileRead,
} from "../../tool/handlers/read.js";
import { classifyCompactToolText } from "../../compact/microcompact.js";
import { scanToolPairs } from "../../compact/rounds.js";
import {
  createReadFileStatePathKey,
  requestedPathField,
  setReadFileStateEntry,
} from "../../tool/read-file-state.js";
import { resolveApprovedPlanFilePath } from "./plan-file-continuity.js";

export type { PostCompactFileRead } from "../../tool/handlers/read.js";

const POST_COMPACT_MAX_FILES = 5;
const POST_COMPACT_MAX_FILE_TOKENS = 5_000;
const POST_COMPACT_MAX_TOTAL_TOKENS = 50_000;
const POST_COMPACT_RESTORE_SOURCE_TOOLS = new Set(["Read", "Write", "Edit"]);
const SKIPPED_FILE_READ: PostCompactFileRead = { type: "skipped" };

export interface PostCompactFileRestore {
  /** compaction 附件：补回的文件内容或引用提示，按选择顺序。 */
  entries: RuntimeMessageEntry[];
  /** compaction 持久化成功后写入 live 表的记录，按选择顺序（最新在前）。 */
  readFileStateEntries: ReadFileStateEntry[];
}

/**
 * compaction 补回文件：按时间从新到旧选文件，重读磁盘上的当前内容。
 * 规则见 docs/design/v2/rewind-compact.md 的“文件恢复”。
 */
export async function buildPostCompactFileRestore(input: {
  excludedPaths?: readonly string[];
  maxFileTokens?: number;
  maxFiles?: number;
  maxTotalTokens?: number;
  preservedEntries?: readonly RuntimeMessageEntry[];
  /** 一次拿到全部候选（规范化路径与工具输入的原始写法），按同样顺序返回读取结果。 */
  readFiles: (
    filePaths: readonly string[],
    requestedPaths: readonly (string | undefined)[],
  ) => Promise<PostCompactFileRead[]>;
  readFileState?: ReadFileStateMap;
  /** 保留段里相对路径的 Read 按它解析，和 Read 工具一致。 */
  workingDirectory?: string;
}): Promise<PostCompactFileRestore> {
  const maxFileTokens = input.maxFileTokens ?? POST_COMPACT_MAX_FILE_TOKENS;
  const maxTotalTokens = input.maxTotalTokens ?? POST_COMPACT_MAX_TOTAL_TOKENS;
  const excludedKeys = new Set((input.excludedPaths ?? []).map((path) => createReadFileStatePathKey(path)));
  const preservedReads = latestReadViews(input.preservedEntries ?? [], input.workingDirectory);
  for (const [key, view] of preservedReads) {
    // 后续 Edit/Write 已改变文件，保留段中的旧 Read 不能替代当前磁盘内容。
    if (view.kind === "body" && input.readFileState?.get(key)?.sourceTool === "Read") {
      excludedKeys.add(key);
    }
  }
  // 先选再读：读取失败或被跳过的文件照样占名额。
  const candidates = Array.from(input.readFileState?.values() ?? [])
    .filter((entry) => entry.sourceTool && POST_COMPACT_RESTORE_SOURCE_TOOLS.has(entry.sourceTool))
    .filter((entry) => !shouldSkipPostCompactReadStatePath(entry.path))
    .filter((entry) => !excludedKeys.has(createReadFileStatePathKey(entry.path)))
    .sort((left, right) => restoreRecency(right) - restoreRecency(left))
    .slice(0, input.maxFiles ?? POST_COMPACT_MAX_FILES);
  const restore: PostCompactFileRestore = { entries: [], readFileStateEntries: [] };
  if (candidates.length === 0) return restore;
  const reads = await input.readFiles(
    candidates.map((entry) => entry.path),
    candidates.map((entry) => entry.requestedPath),
  );

  let totalTokens = 0;
  candidates.forEach((candidate, index) => {
    const restored = toRestoredFile(candidate.path, reads[index]!, maxFileTokens);
    if (!restored) return;
    // 上轮补回的两条附件可能一起落入本次保留段。仍先重读当前文件，不按同文结果或旧路径跳过读取。
    const alreadyVisible = candidate.sourceTool === "Read" &&
      hasMatchingRestorePair(input.preservedEntries, restored.entries);
    if (!alreadyVisible) {
      const tokens = restored.entries.reduce((sum, entry) => sum + estimateTokens(entry.content), 0);
      // 总量超限的文件丢掉，不放提示，也不写记录；后面更小的文件仍可放入。
      if (totalTokens + tokens > maxTotalTokens) return;
      totalTokens += tokens;
      restore.entries.push(...restored.entries);
    }
    // 写回的记录保留原始写法，下一次 compaction 仍按它判定 deny。
    if (restored.readFileStateEntry) {
      restore.readFileStateEntries.push({
        ...restored.readFileStateEntry,
        ...requestedPathField(candidate.requestedPath, restored.readFileStateEntry.path),
      });
    }
  });
  return restore;
}

function hasMatchingRestorePair(
  preserved: readonly RuntimeMessageEntry[] | undefined,
  restored: readonly RuntimeAttachmentEntry[],
): boolean {
  if (!preserved || restored.length !== 2) return false;
  const [call, result] = restored;
  if (!call || !result) return false;
  // 只看同路径最后一条调用说明。缺半对、正文变化或同文用户消息均不能代替本次补回。
  const index = preserved.findLastIndex((entry) =>
    entry.kind === "attachment" && entry.metadata.source === call.metadata.source &&
    entry.content === call.content,
  );
  if (index < 0) return false;
  const next = preserved[index + 1];
  return next?.kind === "attachment" && next.metadata.source === result.metadata.source &&
    next.content === result.content;
}

/** 运行时的补回：排除 plan 文件、上下文前缀里的指令文件和 MEMORY.md，读权限 deny 的文件跳过。 */
export function restorePostCompactFiles(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    preservedEntries: readonly RuntimeMessageEntry[];
    traceContext: TraceContext;
  },
): Promise<PostCompactFileRestore> {
  const instructions = runtime.contextSourceSnapshot?.userInstructions;
  return buildPostCompactFileRestore({
    excludedPaths: [
      resolveApprovedPlanFilePath({
        sessionId: runtime.sessionId,
        workspaceRoot: runtime.workspaceRoot,
      }),
      ...(runtime.memoryRoot ? [join(runtime.memoryRoot, MEMORY_INDEX_FILE_NAME)] : []),
      ...(instructions
        ? normalizedInstructionSources(instructions).map((source) => source.filePath)
        : []),
    ],
    preservedEntries: input.preservedEntries,
    readFiles: (filePaths, requestedPaths) =>
      readPostCompactFiles(runtime, filePaths, requestedPaths, input),
    readFileState: runtime.readFileState,
    workingDirectory: runtime.workingDirectory,
  });
}

/**
 * 持久化成功后调用：原地清空执行器共享的同一个 Map，再写入补回的记录。
 * Map 顺序即最近写入顺序，所以从最旧写到最新，最新的文件排在最后，和其他写入方一致。
 */
export function replaceReadFileStateAfterCompact(
  readFileState: ReadFileStateMap,
  entries: readonly ReadFileStateEntry[],
): void {
  readFileState.clear();
  for (const entry of [...entries].reverse()) setReadFileStateEntry(readFileState, entry);
}

async function readPostCompactFiles(
  runtime: AgentRuntimeInternal,
  filePaths: readonly string[],
  requestedPaths: readonly (string | undefined)[],
  input: { abortSignal?: AbortSignal; traceContext: TraceContext },
): Promise<PostCompactFileRead[]> {
  const fileSystemPort = runtime.fileSystemPort;
  if (!fileSystemPort) return filePaths.map(() => SKIPPED_FILE_READ);
  let denied: boolean[];
  try {
    // 只跳过 deny；ask 规则照常读取，不弹确认。规则加载失败时一个都不读。
    // 修复原因：规则按原始字符串匹配，只用规范化后的绝对路径判定时，`Read(.env)` 这类相对写法的
    // deny 规则拦不住补回，模型同一写法 Read 被拒的文件会被补回。原始写法和规范化路径各判定一次，
    // 任一命中 deny 就跳过。
    const forms = filePaths.map((filePath, index) => {
      const requestedPath = requestedPaths[index];
      return requestedPath === undefined ? [filePath] : [filePath, requestedPath];
    });
    const verdicts = await runtime.executor.areReadsDeniedWithoutPrompt(
      forms.flat(),
      input.traceContext,
    );
    let cursor = 0;
    denied = forms.map((paths) => {
      const hit = verdicts.slice(cursor, cursor + paths.length).includes(true);
      cursor += paths.length;
      return hit;
    });
  } catch (error) {
    if (input.abortSignal?.aborted) throw error;
    logSkippedFileRestore(runtime, input.traceContext, error);
    return filePaths.map(() => SKIPPED_FILE_READ);
  }
  return Promise.all(
    filePaths.map(async (filePath, index) => {
      if (denied[index]) {
        runtime.logger?.info("Post-compact file restore skipped a denied file", {
          ...traceContextToLogContext(input.traceContext),
          event: "compact.file_restore.denied",
          filePath,
          module: "core.runtime",
          status: "completed",
        });
        return SKIPPED_FILE_READ;
      }
      try {
        return await readFileForCompactRestore({
          abortSignal: input.abortSignal,
          filePath,
          fileSystemPort,
          trace: input.traceContext,
          workingDirectory: runtime.workingDirectory,
          workspaceRoot: runtime.workspaceRoot,
        });
      } catch (error) {
        // 取消时整个 compact 取消；其他读取失败只跳过这个文件，它仍占名额。
        if (input.abortSignal?.aborted) throw error;
        logSkippedFileRestore(runtime, input.traceContext, error, filePath);
        return SKIPPED_FILE_READ;
      }
    }),
  );
}

function logSkippedFileRestore(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  error: unknown,
  filePath?: string,
): void {
  runtime.logger?.warn("Post-compact file restore skipped a file", {
    ...traceContextToLogContext(traceContext),
    // 抛出的值不一定是对象（可能是 null），取 code 不能让整个 compaction 失败。
    errorCode: (error as { code?: unknown } | null)?.code,
    event: "compact.file_restore.skipped",
    filePath,
    module: "core.runtime",
    status: "failed",
  });
}

// 正文是两条（调用说明、结果），来源 resume_referenced_session_context，在 user 侧；引用提示是一条，
// 来源 compact_file_reference，和其余 compaction 附件一样投影（docs/design/v2/rewind-compact.md「文件恢复」）。
// 修复原因：正文曾是一条 `\n` 相连的 system 附件，和 Agent 列表等合在一起；模型看到的补回和读文件的结果形态不同。
function toRestoredFile(
  filePath: string,
  read: PostCompactFileRead,
  maxFileTokens: number,
): { entries: RuntimeAttachmentEntry[]; readFileStateEntry?: ReadFileStateEntry } | undefined {
  if (read.type === "skipped") return undefined;
  if (read.type === "too_large") return { entries: [compactFileReferenceEntry(filePath)] };
  if (read.output.truncatedByTokenCap || estimateTokens(read.output.content) > maxFileTokens) {
    // 模型只看到引用提示，记录为部分视图：之后 Read 返回正文，Edit / Write 要求先完整读取。
    return {
      entries: [compactFileReferenceEntry(filePath)],
      readFileStateEntry: { ...read.readFileStateEntry, isPartialView: true },
    };
  }
  return {
    entries: [
      systemReminderAttachmentEntry(
        "resume_referenced_session_context",
        `Called the Read tool with the following input: ${JSON.stringify({ file_path: filePath })}`,
      ),
      systemReminderAttachmentEntry(
        "resume_referenced_session_context",
        `Result of calling the Read tool:\n${formatReadTextToolResult(read.output)}`,
      ),
    ],
    readFileStateEntry: read.readFileStateEntry,
  };
}

// 本进程写入的记录按文件 mtime 排序；冷恢复出的记录按读取时间排序。缺 mtime 时用读取时间。
function restoreRecency(entry: ReadFileStateEntry): number {
  if (entry.restoredFromSession) return entry.readAt.getTime();
  return entry.mtimeMs ?? entry.readAt.getTime();
}

function compactFileReferenceEntry(filePath: string): RuntimeAttachmentEntry {
  return systemReminderAttachmentEntry(
    "compact_file_reference",
    `Note: ${filePath} was read before the last conversation was summarized, but the contents are too large to include. Use Read tool if you need to access it.`,
  );
}

/** 原地降级最新被清理的 Read；不能把旧结果当成新读，改变 Map 的最近使用次序。 */
export function invalidateClearedReadViews(
  readFileState: ReadFileStateMap,
  entries: readonly RuntimeMessageEntry[],
  workingDirectory?: string,
  previousEntries?: readonly RuntimeMessageEntry[],
): void {
  if (readFileState.size === 0) return;
  for (const [key, view] of latestReadViews(entries, workingDirectory)) {
    // 写时复制保证未修改结果保持同一引用。旧占位可能早已由 full compact 从磁盘补回。
    if (view.kind !== "cleared" || previousEntries?.[view.index] === entries[view.index]) continue;
    const current = readFileState.get(key);
    if (current?.sourceTool !== "Read" || current.isPartialView) continue;
    readFileState.set(key, { ...current, isPartialView: true });
  }
}

interface PairedReadView {
  kind: "body" | "cleared";
  index: number;
}

function latestReadViews(
  entries: readonly RuntimeMessageEntry[],
  workingDirectory: string | undefined,
): Map<string, PairedReadView> {
  // ID 可以跨批复用。只有按声明位置配对的成功结果才能证明该路径当前是否有正文；
  // 失败、在途调用和 file_unchanged 不产生新视图，不能覆盖前一次真实读取。
  const views = new Map<string, PairedReadView>();
  const state = scanToolPairs(runtimeCompactMessages(entries), {
    requireCallNames: true,
    // compactGroupKey 在 Runtime 条目上而不在消息上。丢掉它会把跨响应重现的旧 Read 当作有效视图。
    assistantGroupKey: (index) => {
      const entry = entries[index]!;
      return entry.kind === "attachment" ? undefined : entry.compactGroupKey;
    },
    pair: (_assistantIndex, resultIndex, callIndex, assistant, result) => {
      const call = assistant.toolCalls![callIndex]!;
      if (call.name !== "Read" || result.isError) return;
      const filePath = readToolCallFilePath(call.input);
      if (!filePath) return;
      // 与 Read 相同：相对路径才拼 cwd，绝对路径保留自己的盘符/根目录语义。
      const path = workingDirectory && !isAbsolute(filePath) ? resolve(workingDirectory, filePath) : filePath;
      const key = createReadFileStatePathKey(path);
      const content = result.content;
      // 媒体或工具引用旁的说明不是完整文件正文，不能据此取消重读，也不能沿用更早的正文。
      if (typeof content !== "string" && content.some((block) => block.type !== "text")) {
        views.delete(key);
        return;
      }
      const text = typeof content === "string"
        ? content
        : content.map((block) => (block.type === "text" ? block.text : "")).join("");
      const kind = classifyCompactToolText(text);
      if (kind === "unchanged") return;
      if (kind === "body" || kind === "cleared") views.set(key, { kind, index: resultIndex });
      else views.delete(key);
    },
  });
  // 非法配对后的历史无法证明哪次是最新读取，不据此排除补回或改写读取状态。
  if (state === "invalid") views.clear();
  return views;
}

function readToolCallFilePath(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const filePath = (input as { file_path?: unknown }).file_path;
  return typeof filePath === "string" && filePath.length > 0 ? filePath : undefined;
}

function shouldSkipPostCompactReadStatePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return (
    normalized.includes("/.codex/memories/") ||
    normalized.includes("/docs/superpowers/plans/") ||
    normalized.includes("/.git/")
  );
}
