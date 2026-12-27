import { randomUUID } from "node:crypto";
import {
  HostMessageTypes,
  type TaskRealtimeDeliveredEvent,
  type TaskRealtimeEvent,
  type TaskStreamMirrorBatchEvent,
  type TaskStreamWatermark,
} from "@zcode/shared";
import { encodeStreamBatch } from "./stream-batch.js";
import type { PendingStreamBatch, RegisteredRealtimeHost, TaskRealtimeBusLogger, TaskRunLease } from "./types.js";

interface RealtimeRecipient {
  host: RegisteredRealtimeHost;
  scope: symbol;
}

/** 只安排同一总线的同步广播；无权签发、摘除租约或更换 Host。 */
export function createRealtimeBroadcast(
  hosts: ReadonlyMap<string, RegisteredRealtimeHost>,
  streamBatches: ReadonlyMap<TaskRunLease, PendingStreamBatch>,
  logger: TaskRealtimeBusLogger,
) {
  // 只在同步广播栈内有内容。先完成本批所有收件人，再投递 postMessage 重入产生的下一批。
  const broadcasts: Array<() => void> = [];

  function publish(targets: RealtimeRecipient[], origin: RegisteredRealtimeHost, event: TaskRealtimeEvent): void {
    broadcast(() => {
      const delivered = { ...event, originHostId: origin.hostId };
      for (const target of targets) postRealtime(target, delivered);
    });
  }

  function ownerLost(targets: RealtimeRecipient[], lease: TaskRunLease): void {
    broadcast(() => {
      for (const target of targets) postInvalidation(target, lease, "stream_mirror_owner_lost");
    });
  }

  function flushBatch(batch: PendingStreamBatch, targets = recipients(batch.lease.workspaceKey)): void {
    if (batch.pendingOps.length === 0) {
      return;
    }
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }

    const { event, chunks } = encodeStreamBatch(batch, logger);
    const { lease } = batch;
    broadcast(() => {
      for (const target of targets) {
        const events = chunks === undefined ? [event] : target.host === lease.owner ? chunks : [];
        deliverStreamEvents(target, batch, events, event.toSeq);
      }
    });
  }

  function recipients(workspaceKey: string): RealtimeRecipient[] {
    const recipients: RealtimeRecipient[] = [];
    for (const host of hosts.values()) {
      const scope = host.workspaceKeys.get(workspaceKey);
      if (scope) recipients.push({ host, scope });
    }
    return recipients;
  }

  function broadcast(deliver: () => void): void {
    if (broadcasts.push(deliver) !== 1) return;
    try {
      // 数组迭代会继续访问同步重入追加的投递，避免同一观察者先看到后一批。
      for (const send of broadcasts) send();
    } finally {
      broadcasts.length = 0;
    }
  }

  function postRealtime({ host, scope }: RealtimeRecipient, event: TaskRealtimeDeliveredEvent): boolean {
    if (hosts.get(host.hostId) !== host || host.workspaceKeys.get(event.workspaceKey) !== scope) return false;
    // 观察者没有执行租约，重放甚至没有触发消息的源端栈。只保护本次物理投递，不常驻占用。
    host.activePosts++;
    try {
      host.child.postMessage({ type: HostMessageTypes.TaskRealtimeDeliver, event });
      return true;
    } catch {
      // 一个已断开的观察端不能阻断其余广播，也不能把 run lease 卡在 flush 中。
      logger.warn("[task-realtime] event recipient unavailable", { hostId: host.hostId });
      return false;
    } finally {
      host.activePosts--;
    }
  }

  function deliverStreamEvents(
    target: RealtimeRecipient,
    batch: PendingStreamBatch,
    events: TaskStreamMirrorBatchEvent[],
    opSeq: number,
  ): void {
    const { lease, missed } = batch;
    const { host, scope } = target;
    if (missed.get(host) !== scope && events.length && events.every((event) => postRealtime(target, {
      ...event,
      originHostId: lease.owner.hostId,
      deliveryPurpose: host === lease.owner ? "relay_owner" : "observer",
    }))) return;
    // 普通广播、分片、重放中途失败都只影响本订阅代。连 gap 都没送达时，下一批先补当前水位。
    if (postInvalidation(target, lease, "stream_mirror_gap", { runId: lease.runId, opSeq })) {
      missed.delete(host);
    } else if (host.workspaceKeys.get(lease.workspaceKey) === scope) {
      missed.set(host, scope);
    }
  }

  function replayVisibleRunsToHost(host: RegisteredRealtimeHost, workspaceKeys: Iterable<string>): void {
    const visible = new Set(workspaceKeys);
    // 订阅时固定可见前缀；回投中发布的新批次由实时通道顺序投递，不能再随重放发一次。
    const deliveries: Array<() => void> = [];
    for (const batch of streamBatches.values()) {
      const { workspaceKey } = batch.lease;
      const scope = host.workspaceKeys.get(workspaceKey);
      if (!scope || !visible.has(workspaceKey)) continue;
      const opSeq = batch.nextOpSeq - 1;
      if (!opSeq) continue; // 首批还在聚合，没有已分配的序号需要补齐。
      // 同一 Host 重进工作区时，bridge 仍保留旧 eventId；仅换投递号，业务水位保持不变。
      const events = !batch.replayUnavailable && batch.replay[0]?.fromSeq === 1 &&
        batch.replay.at(-1)?.toSeq === opSeq
        ? batch.replay.map((event) => ({ ...event, eventId: randomUUID() }))
        : [];
      deliveries.push(() => deliverStreamEvents({ host, scope }, batch, events, opSeq));
    }
    if (deliveries.length) broadcast(() => {
      for (const deliver of deliveries) deliver();
    });
  }

  function postInvalidation(
    target: RealtimeRecipient,
    lease: TaskRunLease,
    reason: "stream_mirror_owner_lost" | "stream_mirror_gap",
    streamWatermark?: TaskStreamWatermark,
  ): boolean {
    return postRealtime(target, {
      type: "task_snapshot_invalidated",
      eventId: randomUUID(),
      workspacePath: lease.workspacePath,
      workspaceIdentity: lease.workspaceIdentity,
      workspaceKey: lease.workspaceKey,
      reason,
      traceId: lease.traceId,
      createdAt: Date.now(),
      taskId: lease.taskId,
      ...(streamWatermark ? { streamWatermark } : {}),
      originHostId: lease.owner.hostId,
    });
  }

  return { recipients, publish, ownerLost, flushBatch, replayVisibleRunsToHost };
}
