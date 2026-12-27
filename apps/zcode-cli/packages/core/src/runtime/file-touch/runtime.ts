import { isAbsolute, relative, resolve, sep } from "node:path";
import { isPathWithin } from "@zcode/shared/node";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import type { DiffHunk, TurnId } from "@zcode/contracts";
import type { ToolCall } from "../../agent/turn-state.js";
import { createReadFileStatePathKey } from "../../tool/read-file-state.js";
import type { ToolExecutionResult } from "../../tool/types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { bindingKey, type FileTouchWorkspace } from "./exchange.js";
import { FileTouchIndex, mergeRanges, type FileTouchLineRange, type FileTouchMutation, type FileTouchTarget } from "./index.js";

const MAX_INTENT_CHARS = 200;
const indexes = new Map<string, FileTouchIndex>();

function acquire(key: string, handle: FileTouchTarget, workspace?: FileTouchWorkspace) {
  const index = indexes.get(key) ?? new FileTouchIndex({ workspace });
  indexes.set(key, index);
  const unregister = index.registerSession(handle);
  return {
    handle, index, key,
    close() {
      unregister();
      // 最后一个目标离开时索引自行释放监听；这里只移除仍指向它的绑定。
      if (index.sessionCount() === 0 && indexes.get(key) === index) indexes.delete(key);
    },
  };
}

/** 无执行器的嵌入调用只能显式在本进程协作；不与有权限的 runtime 共享索引或读取磁盘信号。 */
export function registerFileTouchSession(input: {
  handle: FileTouchTarget;
  workspaceDirectory: string;
}): () => void {
  return acquire(resolve(input.workspaceDirectory), input.handle).close;
}

export function existingFileTouchIndex(workspaceDirectory: string): FileTouchIndex | undefined {
  return indexes.get(resolve(workspaceDirectory));
}

interface SettlementTurn {
  turnId: TurnId;
  toolDisallowlist?: readonly string[];
}

// 只读轮仍有真实的 Read 快照需要失效，不能把禁止写入/提示当成禁止订阅读取证据。
function allowsEdits(runtime: AgentRuntimeInternal): boolean {
  return !runtime.config.planEnabled && runtime.config.mode !== "plan" && runtime.config.toolset !== "explore";
}

// fork 的 parentID 只记录历史来源；独立运行后仍应与来源会话互相检查。
function cooperatingParent(runtime: AgentRuntimeInternal) {
  return runtime.config.taskType === "fork" ? undefined : runtime.config.parentSessionId;
}

type RuntimeRegistration = (turn?: SettlementTurn) => ReturnType<typeof acquire> | undefined;
const registrations = new WeakMap<AgentRuntimeInternal, RuntimeRegistration>();

function warn(runtime: AgentRuntimeInternal, error: unknown): void {
  // fs 异常包含绝对路径，schema 异常可能包含不可信字段；生产日志只保留错误类别。
  runtime.logger?.warn("File touch cooperation unavailable", {
    event: "file_touch.unavailable",
    errorType: error instanceof Error ? error.name : "unknown",
    module: "core.runtime",
    sessionId: runtime.sessionId,
  });
}

/** 在首笔真实读写时读取恢复后的身份，不能把构造时的默认 cwd 当成已恢复的工作区。 */
export function registerRuntimeFileTouchSession(
  runtime: AgentRuntimeInternal,
  readIdentity: () => string | undefined,
): () => void {
  let binding: ReturnType<typeof acquire> | undefined;
  let turnRef: WeakRef<SettlementTurn> | undefined;
  const workspace = (): FileTouchWorkspace | undefined => {
    const workspaceIdentity = readIdentity()?.trim();
    const remoteSessionId = runtime.config.remoteSessionId?.trim();
    const remote = runtime.isRemoteWorkspace() || isRemoteWorkspaceIdentity(workspaceIdentity ?? "");
    if ((remote && !remoteSessionId) || ((remote || remoteSessionId) && !workspaceIdentity)) return;
    return {
      workspaceDirectory: runtime.config.subagentContext?.indexWorkspaceRoot ?? runtime.workspaceRoot,
      workspaceIdentity,
      workspacePath: runtime.config.workspacePath,
      remoteSessionId,
    };
  };
  const getRegistration: RuntimeRegistration = (turn) => {
    if (runtime.shutdownSignal.aborted || registrations.get(runtime) !== getRegistration) return;
    if (turn && turn.turnId !== runtime.activeTurn?.turnId) return;
    // 只弱引用正在执行的 turn；不能为告警持有工具正文，也不能漏掉轮中追加的禁用名单。
    turnRef = turn && new WeakRef(turn);
    const scope = workspace();
    if (!scope) {
      binding?.close();
      binding = undefined;
      return;
    }
    const key = bindingKey(scope);
    const executionRoot = runtime.workspaceRoot;
    const parentSessionId = cooperatingParent(runtime);
    if (binding?.key === key && binding.handle.executionRoot === executionRoot &&
        binding.handle.parentSessionId === parentSessionId) return binding;
    binding?.close();
    const isCurrent = () => {
      if (runtime.shutdownSignal.aborted || registrations.get(runtime) !== getRegistration) return false;
      const live = workspace();
      return !!live && key === bindingKey(live) && runtime.workspaceRoot === executionRoot &&
        cooperatingParent(runtime) === parentSessionId;
    };
    const allowed = () => {
      const live = turnRef?.deref();
      return isCurrent() && (!turnRef || (!!live && live.turnId === runtime.activeTurn?.turnId &&
        !live.toolDisallowlist?.includes("Read"))) &&
        !runtime.config.toolDisallowlist?.includes("Read") && !!runtime.registry.get("Read");
    };
    binding = acquire(key, {
      executionRoot,
      // 读取证据归工作区注册，不归上次工具轮；空闲或新轮首次结算前仍要撤销旧快照。
      // 仅发布和 steer 要求当前轮仍可用且有权读取，不能用旧 turnRef 阻止本地失效。
      isCurrent,
      sessionId: runtime.sessionId,
      parentSessionId,
      canEdit: () => allowed() && allowsEdits(runtime),
      currentTurn: () => allowed() ? runtime.activeTurn?.turnId : undefined,
      captureReadEvidence: (path) => {
        const fileKey = createReadFileStatePathKey(path);
        const entry = runtime.readFileState?.get(fileKey);
        if (!entry) return;
        // 监听、补扫与重读可以交错。弱引用只认登记时的条目，不能保留旧正文或删掉新视图。
        const generation = new WeakRef(entry);
        return () => {
          const previous = generation.deref();
          if (previous && runtime.readFileState.get(fileKey) === previous) runtime.readFileState.delete(fileKey);
        };
      },
      canRead: async (paths) => {
        if (!allowed()) return false;
        // Read 规则也接受相对写法，cd 之后仍要同时按工具 cwd 和工作区根判断。
        const forms = new Set(paths);
        for (const path of paths) {
          if (!isAbsolute(path)) continue;
          const requested = runtime.readFileState?.get(createReadFileStatePathKey(path))?.requestedPath;
          if (requested) forms.add(requested);
          const fromCwd = relative(runtime.workingDirectory, path);
          forms.add(fromCwd);
          forms.add(fromCwd.split(sep).join("/"));
        }
        const verdicts = await runtime.executor.areReadsDeniedWithoutPrompt(
          [...forms], runtime.activeTurn?.traceContext ?? runtime.rootTraceContext,
        );
        return allowed() && verdicts.length === forms.size && verdicts.every((denied) => denied === false);
      },
      steer: async (input, expectedTurnId) => {
        if (!allowed() || !allowsEdits(runtime) || !expectedTurnId || runtime.activeTurn?.turnId !== expectedTurnId) {
          return { kind: "rejected", reason: "no_active_turn" };
        }
        const result = await runtime.steerTurn({
          delivery: "guide", inputPresentation: "task_notification_steer", input, expectedTurnId,
        });
        if (result.kind === "rejected") runtime.logger?.debug("File touch notice dropped", {
          event: "file_touch.rejected", reason: result.reason,
        });
        return result;
      },
      onFailure: (error) => warn(runtime, error),
    }, scope);
    return binding;
  };
  registrations.set(runtime, getRegistration);
  return () => {
    if (registrations.get(runtime) === getRegistration) registrations.delete(runtime);
    binding?.close();
    binding = undefined;
  };
}

/** 唯一结算入口。只投影已确认副作用，不因工具后续步骤失败丢掉已经完成的写入。 */
export async function noteFileTouchConflicts(
  runtime: AgentRuntimeInternal,
  results: readonly ToolExecutionResult[],
  toolCallById: ReadonlyMap<string, ToolCall>,
  turn?: SettlementTurn,
): Promise<void> {
  try {
    const registration = registrations.get(runtime);
    const local = registration ? undefined : existingFileTouchIndex(runtime.workingDirectory);
    if (!registration && !local) return;
    const mutations: FileTouchMutation[] = [];
    const readPaths = new Set<string>();
    for (const result of results) {
      // 只订阅执行器已经记录的成功 Read，不从输入猜测路径，也不把读取冒充写入。
      if (registration && result.success && result.toolName === "Read" && result.readFileStateMetadata?.tool === "Read") {
        readPaths.add(resolve(runtime.workingDirectory, result.readFileStateMetadata.path));
      }
      if (!result.fileMutations?.length) continue;
      if (registration && (runtime.registry.get(result.toolName)?.metadata.readOnly !== false ||
          turn?.toolDisallowlist?.includes(result.toolName))) continue;
      const intent = readToolIntent(toolCallById.get(result.toolCallId)?.input);
      for (const mutation of result.fileMutations) {
        if (mutation.checkpointMissing || (!mutation.formatChanged && mutation.beforeContent === mutation.afterContent)) continue;
        const absolute = resolve(runtime.workingDirectory, mutation.path);
        if (local && !isPathWithin(runtime.workingDirectory, absolute)) continue;
        mutations.push({
          ...(intent ? { intent } : {}),
          path: local ? relative(runtime.workingDirectory, absolute).split(sep).join("/") : absolute,
          // ApplyPatch 删文件/移动源路径时，diff 只剩第 1 行的删除点；文件消失或字节格式变更实际影响全文件。
          ranges: mutation.afterContent === null || mutation.formatChanged ? [] : lineRangesOf(mutation.structuredPatch),
          toolName: result.toolName,
        });
      }
    }
    if (!mutations.length && !readPaths.size) return;
    const binding = registration?.(turn);
    const index = binding?.index ?? local;
    await index?.record({ mutations, readPaths: [...readPaths], sessionId: runtime.sessionId }, binding?.handle);
  } catch (error) {
    warn(runtime, error);
  }
}

function readToolIntent(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return;
  const intent = (input as Record<string, unknown>).intent;
  if (typeof intent !== "string") return;
  const trimmed = intent.trim();
  return trimmed.length <= MAX_INTENT_CHARS ? trimmed : `${trimmed.slice(0, MAX_INTENT_CHARS - 1)}…`;
}

function lineRangesOf(hunks: readonly DiffHunk[]): FileTouchLineRange[] {
  const ranges: FileTouchLineRange[] = [];
  for (const hunk of hunks) {
    let cursor = Math.max(1, hunk.newStart);
    if (!hunk.lines.length) {
      ranges.push({ start: cursor, end: cursor + Math.max(1, hunk.newLines) - 1 });
      continue;
    }
    // 工具生成的 hunk 含三行展示上下文。直接用 newLines 会把相邻但不相交的两次编辑判为冲突。
    let start: number | undefined;
    const finish = () => {
      if (start !== undefined) ranges.push({ start, end: Math.max(start, cursor - 1) });
      start = undefined;
    };
    for (const line of hunk.lines) {
      if (line.startsWith(" ")) {
        finish();
        cursor++;
      } else if (line.startsWith("+") || line.startsWith("-")) {
        start ??= cursor;
        if (line.startsWith("+")) cursor++;
      }
    }
    finish();
  }
  return mergeRanges(ranges);
}
