import { randomUUID } from "node:crypto";
import type {
  TaskStreamMirrorBatchEvent,
  TaskStreamMirrorOp,
  TaskStreamMirrorPublishOp,
} from "@zcode/shared";
import type { PendingStreamBatch, TaskRealtimeBusLogger, TaskRunLease } from "./types.js";

const STREAM_MIRROR_MAX_REPLAY_BATCHES = 60;
const STREAM_MIRROR_MAX_REPLAY_BYTES = 512 * 1024;
const STREAM_MIRROR_MAX_BATCH_BYTES = 512 * 1024;
const STREAM_MIRROR_TEXT_OP_MAX_CHARS = 64 * 1024; // 控制字符 JSON 转义后每个码元最多 6 字节。

/** 消费原批次的 pendingOps，按最终分片分配序号。未分片时所有收件人使用同一 event。 */
export function encodeStreamBatch(batch: PendingStreamBatch, logger: TaskRealtimeBusLogger) {
  const coalesced = splitLargeTextOps(coalesceOps(batch.pendingOps));
  batch.pendingOps = [];
  const ops: TaskStreamMirrorOp[] = coalesced.map((op) => ({
    ...op,
    seq: batch.nextOpSeq++,
  }));
  const { lease } = batch;
  const event: TaskStreamMirrorBatchEvent = {
    type: "task_stream_mirror_batch",
    eventId: randomUUID(),
    workspacePath: lease.workspacePath,
    workspaceIdentity: lease.workspaceIdentity,
    workspaceKey: lease.workspaceKey,
    traceId: lease.traceId,
    createdAt: Date.now(),
    taskId: lease.taskId,
    runId: lease.runId,
    ownerClientId: lease.ownerClientId,
    ownerDeviceLabel: lease.ownerDeviceLabel,
    batchSeq: batch.nextBatchSeq++,
    fromSeq: ops[0]?.seq ?? batch.nextOpSeq,
    toSeq: ops[ops.length - 1]?.seq ?? batch.nextOpSeq - 1,
    ops,
    terminal: ops.some(
      (op) => op.kind === "stream_event" && isTerminalEventType(op.event.type),
    ),
  };
  let chunks: TaskStreamMirrorBatchEvent[] | undefined;
  try {
    const bytes = mirrorBytes(lease, event);
    if (bytes <= STREAM_MIRROR_MAX_BATCH_BYTES) {
      rememberReplayBatch(batch, event, bytes);
    } else {
      // 超限时只有原 owner 消费连续分片，观察端走快照。单条不可拆的事件不能投递半批。
      discardReplay(batch);
      chunks = splitOversizedBatchForOwner(batch, event);
    }
  } catch {
    // stream payload 允许透传扩展字段。不可 JSON 序列化时同样保留水位，不阻断其他租约清理。
    discardReplay(batch);
    chunks = [];
    logger.warn("[task-realtime] could not encode stream batch", { hostId: lease.owner.hostId });
  }
  return { event, chunks };
}

function mirrorBytes(lease: TaskRunLease, event: TaskStreamMirrorBatchEvent): number {
  // 按较长的 owner 信封计量，分片与重放复用同一字节口径。
  return Buffer.byteLength(JSON.stringify({
    ...event, originHostId: lease.owner.hostId, deliveryPurpose: "relay_owner",
  }), "utf8");
}

function discardReplay(batch: PendingStreamBatch): void {
  batch.replayUnavailable = true;
  batch.replay.length = 0;
  batch.replayBytes = 0;
}

function splitOversizedBatchForOwner(
  batch: PendingStreamBatch,
  event: TaskStreamMirrorBatchEvent,
): TaskStreamMirrorBatchEvent[] {
  const chunks: TaskStreamMirrorBatchEvent[] = [];
  let pendingOps: TaskStreamMirrorOp[] = [];

  const createChunk = (
    ops: TaskStreamMirrorOp[],
    batchSeq: number,
  ): TaskStreamMirrorBatchEvent => ({
    ...event,
    eventId: ops.length ? randomUUID() : event.eventId,
    batchSeq,
    fromSeq: ops[0]?.seq ?? event.fromSeq,
    toSeq: ops[ops.length - 1]?.seq ?? event.toSeq,
    ops,
    terminal: ops.some(
      (op) => op.kind === "stream_event" && isTerminalEventType(op.event.type),
    ),
  });

  // 原 batchSeq 已经预留，首片必须复用它。空壳按当前 from/to 计量，正文只序列化一次，
  // 不在每次追加时重建并序列化整个前缀。false 比 true 多一个字节，预算以 false 为准。
  let batchSeq = event.batchSeq;
  let opsBytes = 0;
  const fits = (op: TaskStreamMirrorOp, bytes: number) => {
    const fromSeq = pendingOps[0]?.seq ?? op.seq;
    const envelope = { ...createChunk([], batchSeq), fromSeq, toSeq: op.seq };
    return mirrorBytes(batch.lease, envelope) + opsBytes + bytes +
      (pendingOps.length ? 1 : 0) <= STREAM_MIRROR_MAX_BATCH_BYTES;
  };
  for (const op of event.ops) {
    const bytes = Buffer.byteLength(JSON.stringify(op));
    if (!fits(op, bytes)) {
      if (!pendingOps.length) return [];
      chunks.push(createChunk(pendingOps, batchSeq));
      pendingOps = [];
      opsBytes = 0;
      batchSeq++;
      if (!fits(op, bytes)) return [];
    }
    opsBytes += bytes + (pendingOps.length ? 1 : 0);
    pendingOps.push(op);
  }
  if (pendingOps.length) chunks.push(createChunk(pendingOps, batchSeq));
  batch.nextBatchSeq = batchSeq + 1;
  return chunks;
}

function coalesceOps(ops: TaskStreamMirrorPublishOp[]): TaskStreamMirrorPublishOp[] {
  const coalesced: TaskStreamMirrorPublishOp[] = [];
  for (const op of ops) {
    const previous = coalesced[coalesced.length - 1];
    if (canMergeTextChunk(previous, op)) {
      const current = op as Extract<TaskStreamMirrorPublishOp, { kind: "stream_event" }> & {
        event: { content: string };
      };
      coalesced[coalesced.length - 1] = {
        kind: "stream_event",
        event: {
          ...previous.event,
          content: previous.event.content + current.event.content,
        },
      };
      continue;
    }
    if (
      previous?.kind === "stream_event" &&
      op.kind === "stream_event" &&
      isRedundantStateEvent(op.event.type) &&
      previous.event.type === op.event.type &&
      previous.event.taskId === op.event.taskId
    ) {
      coalesced[coalesced.length - 1] = op;
      continue;
    }
    coalesced.push(op);
  }
  return coalesced;
}

function splitLargeTextOps(ops: TaskStreamMirrorPublishOp[]): TaskStreamMirrorPublishOp[] {
  const splitOps: TaskStreamMirrorPublishOp[] = [];
  for (const op of ops) {
    if (
      op.kind !== "stream_event" ||
      (op.event.type !== "agent_message_chunk" && op.event.type !== "agent_thought_chunk") ||
      typeof op.event.content !== "string" ||
      op.event.content.length <= STREAM_MIRROR_TEXT_OP_MAX_CHARS
    ) {
      splitOps.push(op);
      continue;
    }

    // 文本 chunk 可能被 coalesce 合成超大单 op；后续即使按 op 分 batch，
    // 单个 op 仍会超过 RPC 安全预算。这里先把文本切成连续小 op，再统一分配 seq。
    const content = op.event.content;
    for (let offset = 0; offset < content.length;) {
      let end = Math.min(content.length, offset + STREAM_MIRROR_TEXT_OP_MAX_CHARS);
      // 分片不能把一个 UTF-16 代理对劈开；每片都可能被独立编码后交给前端。
      if (end < content.length && content.charCodeAt(end - 1) >= 0xd800 &&
          content.charCodeAt(end - 1) <= 0xdbff && content.charCodeAt(end) >= 0xdc00 &&
          content.charCodeAt(end) <= 0xdfff) end--;
      splitOps.push({
        kind: "stream_event",
        event: { ...op.event, content: content.slice(offset, end) },
      });
      offset = end;
    }
  }
  return splitOps;
}

function canMergeTextChunk(
  previous: TaskStreamMirrorPublishOp | undefined,
  op: TaskStreamMirrorPublishOp,
): previous is Extract<TaskStreamMirrorPublishOp, { kind: "stream_event" }> & {
  event: {
    type: "agent_message_chunk" | "agent_thought_chunk";
    taskId: string;
    traceId: string;
    content: string;
  };
} {
  return (
    previous?.kind === "stream_event" &&
    op.kind === "stream_event" &&
    (op.event.type === "agent_message_chunk" || op.event.type === "agent_thought_chunk") &&
    previous.event.type === op.event.type &&
    previous.event.taskId === op.event.taskId &&
    previous.event.traceId === op.event.traceId &&
    "content" in previous.event &&
    "content" in op.event &&
    typeof previous.event.content === "string" &&
    typeof op.event.content === "string"
  );
}

function isRedundantStateEvent(type: string): boolean {
  return type === "usage_update" || type === "session_info_update" || type === "plan";
}

export function isTerminalEventType(type: string): boolean {
  return type === "task_complete" || type === "task_error";
}

export function isTerminalOrImmediateOp(op: TaskStreamMirrorPublishOp): boolean {
  return (
    op.kind === "stream_event" &&
    (op.event.type === "permission_request" || op.event.type === "elicitation_request" ||
      isTerminalEventType(op.event.type))
  );
}

function rememberReplayBatch(
  batch: PendingStreamBatch,
  event: TaskStreamMirrorBatchEvent,
  bytes: number,
): void {
  if (batch.replayUnavailable) return;
  // 仅允许从 seq=1 重放。丢失前缀后尾部不能独立消费，保留水位即可。
  if (batch.replay.length >= STREAM_MIRROR_MAX_REPLAY_BATCHES ||
      batch.replayBytes + bytes > STREAM_MIRROR_MAX_REPLAY_BYTES) {
    discardReplay(batch);
    return;
  }
  batch.replay.push(event);
  batch.replayBytes += bytes;
}
