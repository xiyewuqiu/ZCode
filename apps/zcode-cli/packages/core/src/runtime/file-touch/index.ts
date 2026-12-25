// ============================================================
// 窄文件冲突告警（docs/specs/desktop-agent-evolution.md §6.2 Wave 1.1）
// ============================================================
// 对照 jcode `crates/jcode-app-core/src/server/file_touch_service.rs`：每个会话记录自己改过哪些文件，
// 别的会话再改同一个文件时，给**先改的那个会话**发一条窄告警（只讲重叠与意图，不带 diff）。
//
// 事实源与边界：
// - 只吃 `ToolExecutionResult.fileMutations`（写/改）。只读工具不产生 mutation，索引里也就没有只读触碰。
// - 索引是**进程内**、按工作目录隔离的。覆盖父/子 agent 与并行子 agent；桌面两个窗口各自一个 CLI 进程时
//   彼此看不到（跨进程需要 Host 侧注册表，见 spec §7 Wave 2）。
// - 投递复用既有的 `steerTurn`（`task_notification_steer` 呈现），不新增会话事件类型。

import { isAbsolute, relative, resolve } from "node:path";
import type { DiffHunk, SessionId, TurnSteerResult } from "@zcode/contracts";
import type { FileMutationRecord, ToolExecutionResult } from "../../tool/types.js";
import type { ToolCall } from "../../agent/turn-state.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** 闭区间行号；`end === start` 表示单行。 */
export interface FileTouchLineRange {
  end: number;
  start: number;
}

export interface FileTouchMutation {
  /** 相对工作目录的路径（索引内部统一成这个形态）。 */
  path: string;
  /** 本次改动的行区间；空数组表示「整文件」（无法判定，按相交处理）。 */
  ranges: FileTouchLineRange[];
  toolName: string;
  intent?: string;
}

/** 冲突告警的投递目标：一个会话的可 steer 入口。 */
export interface FileTouchTarget {
  parentSessionId?: SessionId;
  sessionId: SessionId;
  steer(input: string): Promise<TurnSteerResult>;
}

export interface FileTouchConflict {
  intent?: string;
  /** 与目标会话此前触碰相交的区间；空数组表示区间未知。 */
  overlaps: FileTouchLineRange[];
  path: string;
  /** 修改方会话。 */
  sessionId: SessionId;
  toolName: string;
}

interface FileTouchRecord {
  at: number;
  intent?: string;
  ranges: FileTouchLineRange[];
  toolName: string;
}

interface FileTouchSession {
  handle: FileTouchTarget;
  /** 路径 → 本会话最后一次改动。 */
  touches: Map<string, FileTouchRecord>;
  /** 已告警过的 `${path}\0${otherSessionId}`：同一对会话同一路径只报一次。 */
  warned: Set<string>;
}

/** 一条告警里最多列出的冲突条数。 */
const MAX_CONFLICTS_PER_NOTICE = 8;
const MAX_INTENT_CHARS = 200;
/** 跨结算合并窗口：同一批次内多条改动合成一条 steer。 */
const DEFAULT_COALESCE_MS = 200;

export interface FileTouchIndexOptions {
  /** 合并窗口（毫秒）。测试传 0 也只是「下一个宏任务再冲刷」，可用 flush() 立即冲刷。 */
  coalesceMs?: number;
  onDeliveryError?: (error: unknown, targetSessionId: SessionId) => void;
}

/**
 * 按工作目录隔离的文件触碰索引。所有方法都在单线程事件循环里同步改状态，
 * 只有投递（steerTurn）是异步的。
 */
export class FileTouchIndex {
  private readonly sessions = new Map<string, FileTouchSession>();
  /** 目标会话 → (`${path}\0${other}` → 冲突)，等待冲刷。 */
  private readonly pending = new Map<string, Map<string, FileTouchConflict>>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: FileTouchIndexOptions) {}

  registerSession(handle: FileTouchTarget): void {
    const key = String(handle.sessionId);
    const existing = this.sessions.get(key);
    if (existing) {
      existing.handle = handle;
      return;
    }
    this.sessions.set(key, { handle, touches: new Map(), warned: new Set() });
  }

  unregisterSession(sessionId: SessionId): void {
    const key = String(sessionId);
    this.sessions.delete(key);
    this.pending.delete(key);
    // 别的会话里记着的「已告警给对方」也该清掉：对方再注册回来是新生命周期。
    // 遍历时删除当前项是 Set 的合法用法（不会跳过后续项），不需要先拷贝一份。
    for (const session of this.sessions.values()) {
      for (const warned of session.warned) {
        if (warned.endsWith(`\0${key}`)) session.warned.delete(warned);
      }
    }
  }

  /**
   * 登记一批写/改并返回**本次新发现**的冲突。同一对（目标, 路径, 修改方）只返回一次；
   * 目标会话自己再次改这个路径会重置那条告警记录，之后别的会话再改会重新报。
   */
  noteTouches(input: {
    mutations: readonly FileTouchMutation[];
    sessionId: SessionId;
  }): FileTouchConflict[] {
    const source = this.sessions.get(String(input.sessionId));
    if (!source || input.mutations.length === 0) return [];
    const at = Date.now();
    const conflicts: FileTouchConflict[] = [];

    for (const mutation of input.mutations) {
      for (const target of this.sessions.values()) {
        if (target === source) continue;
        if (isRelated(target.handle, source.handle)) continue;
        const previous = target.touches.get(mutation.path);
        if (!previous) continue;
        const warnedKey = `${mutation.path}\0${String(source.handle.sessionId)}`;
        if (target.warned.has(warnedKey)) continue;
        const overlaps = intersectRanges(mutation.ranges, previous.ranges);
        // 两侧都有区间且不相交：不是同一个区域，不报。
        if (overlaps === undefined) continue;
        target.warned.add(warnedKey);
        const conflict: FileTouchConflict = {
          ...(mutation.intent === undefined ? {} : { intent: mutation.intent }),
          overlaps,
          path: mutation.path,
          sessionId: source.handle.sessionId,
          toolName: mutation.toolName,
        };
        conflicts.push(conflict);
        this.enqueue(target.handle.sessionId, conflict);
      }

      source.touches.set(mutation.path, {
        at,
        ...(mutation.intent === undefined ? {} : { intent: mutation.intent }),
        ranges: mutation.ranges,
        toolName: mutation.toolName,
      });
      // 本会话又改过这个路径：清零与它相关的告警记录（「首次编辑才报」的边界）。
      for (const warned of source.warned) {
        if (warned.startsWith(`${mutation.path}\0`)) source.warned.delete(warned);
      }
    }

    this.schedule();
    return conflicts;
  }

  /** 立即冲刷挂起的告警；返回成功入队（queued）的条数。 */
  async flush(): Promise<number> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const batches = [...this.pending.entries()];
    this.pending.clear();
    let delivered = 0;
    for (const [targetKey, conflicts] of batches) {
      const target = this.sessions.get(targetKey);
      if (!target || conflicts.size === 0) continue;
      const text = formatFileConflictNotice([...conflicts.values()]);
      try {
        const result = await target.handle.steer(text);
        if (result.kind === "queued") delivered += 1;
      } catch (error) {
        this.options.onDeliveryError?.(error, target.handle.sessionId);
      }
    }
    return delivered;
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending.clear();
    this.sessions.clear();
  }

  /** 本索引里当前登记的会话数（诊断与测试用）。 */
  sessionCount(): number {
    return this.sessions.size;
  }

  private enqueue(targetSessionId: SessionId, conflict: FileTouchConflict): void {
    const key = String(targetSessionId);
    const batch = this.pending.get(key) ?? new Map<string, FileTouchConflict>();
    // 同一路径同一修改方只留一条（合并窗口内重复触发不放大文本）。
    batch.set(`${conflict.path}\0${String(conflict.sessionId)}`, conflict);
    this.pending.set(key, batch);
  }

  private schedule(): void {
    if (this.timer || this.pending.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.options.coalesceMs ?? DEFAULT_COALESCE_MS);
    // 告警不该拖着进程不退出。
    this.timer.unref?.();
  }
}

/** 冲突告警的模型面文本：路径 + 重叠区间 + 工具 + 意图，**不**带 diff。 */
export function formatFileConflictNotice(conflicts: readonly FileTouchConflict[]): string {
  const shown = conflicts.slice(0, MAX_CONFLICTS_PER_NOTICE);
  const lines = [
    "<file-conflict-notice>",
    "<note>Another session modified a file you edited earlier in this workspace. Re-read it before your next write; no diff is included.</note>",
  ];
  for (const conflict of shown) {
    const attributes = [
      `path="${escapeXmlText(conflict.path)}"`,
      `tool="${escapeXmlText(conflict.toolName)}"`,
      `session="${escapeXmlText(String(conflict.sessionId))}"`,
    ];
    const range = formatRanges(conflict.overlaps);
    if (range) attributes.push(`overlap="${range}"`);
    if (conflict.intent) attributes.push(`intent="${escapeXmlText(conflict.intent)}"`);
    lines.push(`<conflict ${attributes.join(" ")} />`);
  }
  if (conflicts.length > shown.length) {
    lines.push(`<omitted count="${conflicts.length - shown.length}" />`);
  }
  lines.push("</file-conflict-notice>");
  return lines.join("\n");
}

interface WorkspaceIndexRecord {
  index: FileTouchIndex;
  /** 引用计数：同一目录的多个会话共用一份索引。 */
  refs: number;
}

// 工作目录（绝对路径规范化后）→ 索引。只活在当前进程，进程退出即释放。
const workspaceIndexes = new Map<string, WorkspaceIndexRecord>();

/** 本进程里某工作目录的索引；不存在时返回 undefined（诊断/测试用）。 */
export function existingFileTouchIndex(workspaceDirectory: string): FileTouchIndex | undefined {
  return workspaceIndexes.get(resolve(workspaceDirectory))?.index;
}

/**
 * 登记一个会话并返回注销函数。引用计数到 0 时连索引一起丢掉，
 * 避免测试和长时间运行的进程攒下一堆空索引。
 */
export function registerFileTouchSession(input: {
  handle: FileTouchTarget;
  workspaceDirectory: string;
}): () => void {
  const key = resolve(input.workspaceDirectory);
  const existing = workspaceIndexes.get(key);
  const record: WorkspaceIndexRecord = existing ?? {
    index: new FileTouchIndex({ coalesceMs: DEFAULT_COALESCE_MS }),
    refs: 0,
  };
  record.refs += 1;
  workspaceIndexes.set(key, record);
  const index = record.index;
  index.registerSession(input.handle);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    index.unregisterSession(input.handle.sessionId);
    record.refs -= 1;
    if (record.refs <= 0) {
      index.dispose();
      if (workspaceIndexes.get(key) === record) workspaceIndexes.delete(key);
    }
  };
}

/**
 * 结算一批工具结果时登记写/改（唯一入口）。只处理带 `fileMutations` 的结果：
 * 只读工具在这里连索引都不会碰。
 */
export function noteFileTouchConflicts(
  runtime: AgentRuntimeInternal,
  results: readonly ToolExecutionResult[],
  toolCallById: ReadonlyMap<string, ToolCall>,
): void {
  try {
    const mutations = collectFileTouchMutations(runtime, results, toolCallById);
    if (mutations.length === 0) return;
    // 没有登记（未走构造路径的 runtime、索引已释放）就没有告警对象：直接跳过，不新建空索引。
    const index = existingFileTouchIndex(runtime.workingDirectory);
    if (!index) return;
    index.noteTouches({ mutations, sessionId: runtime.sessionId });
  } catch (error) {
    // 告警是锦上添花：索引异常绝不能打断工具结果结算（这里包住整段，含路径解析）。
    runtime.logger?.warn("Failed to record file touch for conflict notice", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "file_touch.note.failed",
      module: "core.runtime",
      sessionId: runtime.sessionId,
    });
  }
}

function collectFileTouchMutations(
  runtime: AgentRuntimeInternal,
  results: readonly ToolExecutionResult[],
  toolCallById: ReadonlyMap<string, ToolCall>,
): FileTouchMutation[] {
  const workspaceDirectory = resolve(runtime.workingDirectory);
  const mutations: FileTouchMutation[] = [];
  for (const result of results) {
    if (!result.fileMutations?.length) continue;
    const intent = readToolIntent(toolCallById.get(result.toolCallId)?.input);
    for (const mutation of result.fileMutations) {
      if (!isRealMutation(mutation)) continue;
      mutations.push({
        ...(intent === undefined ? {} : { intent }),
        path: relativePathFrom(workspaceDirectory, mutation.path),
        ranges: lineRangesOf(mutation.structuredPatch),
        toolName: result.toolName,
      });
    }
  }
  return mutations;
}

// 正文没变（且不是格式/读回不确定）不算一次改动：`fileMutationCheckpointFiles` 用的是同一条判据。
function isRealMutation(mutation: FileMutationRecord): boolean {
  if (mutation.checkpointMissing || mutation.formatChanged) return true;
  if (mutation.beforeContent === null) return true;
  return mutation.beforeContent !== mutation.afterContent;
}

function readToolIntent(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const intent = (input as Record<string, unknown>).intent;
  if (typeof intent !== "string") return undefined;
  const trimmed = intent.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= MAX_INTENT_CHARS ? trimmed : `${trimmed.slice(0, MAX_INTENT_CHARS - 1)}…`;
}

function lineRangesOf(hunks: readonly DiffHunk[]): FileTouchLineRange[] {
  const ranges: FileTouchLineRange[] = [];
  for (const hunk of hunks) {
    const start = Math.max(1, hunk.newStart);
    // newLines 为 0 是纯删除：钉在删除点所在的那一行。
    const end = Math.max(start, hunk.newStart + Math.max(0, hunk.newLines) - 1);
    ranges.push({ end, start });
  }
  return mergeRanges(ranges);
}

function mergeRanges(ranges: readonly FileTouchLineRange[]): FileTouchLineRange[] {
  const sorted = [...ranges].sort((left, right) => left.start - right.start);
  const merged: FileTouchLineRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end);
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

/**
 * 两侧区间的交集。任一侧为空（整文件 / 未知）时按「相交但区间未知」处理，返回空数组；
 * 两侧都有区间且不相交时返回 undefined（不告警）。
 */
export function intersectRanges(
  left: readonly FileTouchLineRange[],
  right: readonly FileTouchLineRange[],
): FileTouchLineRange[] | undefined {
  if (left.length === 0 || right.length === 0) return [];
  const overlaps: FileTouchLineRange[] = [];
  for (const a of left) {
    for (const b of right) {
      const start = Math.max(a.start, b.start);
      const end = Math.min(a.end, b.end);
      if (start <= end) overlaps.push({ end, start });
    }
  }
  return overlaps.length === 0 ? undefined : mergeRanges(overlaps);
}

function formatRanges(ranges: readonly FileTouchLineRange[]): string | undefined {
  if (ranges.length === 0) return undefined;
  return ranges
    .map((range) => (range.start === range.end ? `${range.start}` : `${range.start}-${range.end}`))
    .join(",");
}

function relativePathFrom(workspaceDirectory: string, filePath: string): string {
  const absolute = isAbsolute(filePath) ? filePath : resolve(workspaceDirectory, filePath);
  const relativePath = relative(workspaceDirectory, absolute);
  if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return absolute;
  }
  return relativePath.split("\\").join("/");
}

// 父/子关系不算「另一个并发会话」：上级已经能在工具结果里看到下级的输出，
// 再插一条冲突告警只会干扰协作。
function isRelated(left: FileTouchTarget, right: FileTouchTarget): boolean {
  return (
    left.sessionId === right.parentSessionId || right.sessionId === left.parentSessionId
  );
}

function escapeXmlText(value: string): string {
  return value.replace(/[<>&"]/gu, (char) => {
    switch (char) {
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "&":
        return "&amp;";
      case '"':
        return "&quot;";
      default:
        return char;
    }
  });
}
