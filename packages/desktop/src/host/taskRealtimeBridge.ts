import type { SessionRealtimePort } from "@zcode/services";
import { createServiceLogger } from "@zcode/services/node";
import {
  type TaskRealtimeHostDeliveryKind,
  createUuid,
  type TaskOwnerCommandDelivery,
  type TaskOwnerCommandResult,
  type TaskRealtimeDeliveredEvent,
  type TaskRealtimeEvent,
  type TaskRunLeaseResult,
  HostMessageTypes,
  HostResponseTypes,
  hostIncomingMessageSchema,
  taskOwnerCommandRequestSchema,
  taskRunLeaseAcquireRequestSchema,
} from "@zcode/shared";

const logger = createServiceLogger("task-realtime-bridge");

interface HostRealtimePort extends SessionRealtimePort {
  hasPendingWork(): boolean;
}

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  off(event: "message", listener: (event: { data: unknown }) => void): void;
}

interface HostInitLike {
  type: string;
  hostId?: string;
  deliveryKind?: TaskRealtimeHostDeliveryKind;
}

const DEFAULT_SEEN_EVENT_LIMIT = 1000;

export function createTaskRealtimeBridgeForHostInit(
  message: HostInitLike,
  parentPort: ParentPortLike,
): HostRealtimePort | null {
  if (message.type !== HostMessageTypes.InitLocal) {
    return null;
  }
  if (!message.hostId) {
    return null;
  }

  return createTaskRealtimeBridge({
    hostId: message.hostId,
    deliveryKind: message.deliveryKind,
    parentPort,
  });
}

export function createTaskRealtimeBridge(params: {
  hostId: string;
  deliveryKind?: TaskRealtimeHostDeliveryKind;
  parentPort: ParentPortLike;
  seenEventLimit?: number;
}): HostRealtimePort {
  // 只保留原端口未结算的物理关联号。运行归属始终在 Main，业务命令及结果始终归执行端。
  // 回执可能先于处理者的异步清理完成。两个阶段都退出，才能释放本次物理投递号。
  const ownerDeliveries = new Map<string, { handling: boolean; replied: boolean }>();
  const listeners = new Set<(event: TaskRealtimeDeliveredEvent) => void>();
  const ownerCommandListeners = new Set<(command: TaskOwnerCommandDelivery) => void>();
  const pendingLeaseRequests = new Map<
    string,
    {
      resolve(result: TaskRunLeaseResult): void;
      reject(error: Error): void;
    }
  >();
  const pendingOwnerCommands = new Map<
    string,
    {
      resolve(result: TaskOwnerCommandResult): void;
      reject(error: Error): void;
    }
  >();
  const seenEventIds = new Set<string>();
  const seenEventOrder: string[] = [];
  const seenEventLimit = Math.max(1, params.seenEventLimit ?? DEFAULT_SEEN_EVENT_LIMIT);
  let disposed = false;

  const rememberEventId = (eventId: string): boolean => {
    if (seenEventIds.has(eventId)) {
      return false;
    }

    seenEventIds.add(eventId);
    seenEventOrder.push(eventId);

    while (seenEventOrder.length > seenEventLimit) {
      const removed = seenEventOrder.shift();
      if (removed) {
        seenEventIds.delete(removed);
      }
    }

    return true;
  };

  const publishOwnerCommandResult = (result: TaskOwnerCommandResult): void => {
    const delivery = ownerDeliveries.get(result.commandRequestId);
    if (disposed || !delivery || delivery.replied) return;
    // 回投前认领一次，回投栈退出前仍占用；同步 ACK 后处理者再抛错不能改判或补发。
    delivery.replied = true;
    try {
      params.parentPort.postMessage({ type: HostResponseTypes.TaskOwnerCommandResult, result });
    } catch {
      // 业务动作可能已执行，不能重发。原请求由 Main 按对应的物理投递号收口。
      logger.warn(undefined, "Owner command result delivery failed; outcome unknown.");
    } finally {
      if (!delivery.handling) ownerDeliveries.delete(result.commandRequestId);
    }
  };

  const deliverOwnerCommand = (command: TaskOwnerCommandDelivery): void => {
    const { commandRequestId } = command;
    if (ownerDeliveries.has(commandRequestId)) return;
    const delivery = { handling: true, replied: false };
    ownerDeliveries.set(commandRequestId, delivery);
    const finish = () => {
      delivery.handling = false;
      // void 处理者可在稍后显式回执，返回本身不代表命令成功。
      if (delivery.replied) ownerDeliveries.delete(commandRequestId);
    };
    const fail = () => publishOwnerCommandResult({
      commandRequestId, success: false, code: "OWNER_COMMAND_FAILED",
      error: "Owner command handler unavailable or failed; outcome unknown.",
    });
    // 观察事件可以广播，执行命令不能。存在两个处理者时无法证明唯一归属，拒绝而非双发。
    const [listener] = ownerCommandListeners;
    try {
      if (!listener || ownerCommandListeners.size !== 1) {
        fail();
      } else {
        // 接口允许 void，但实际处理者可以返回 Promise。先发 ACK 后仍要等待原处理者收尾。
        const work: unknown = listener(command);
        if (work !== undefined) {
          void Promise.resolve(work).catch(fail).finally(finish);
          return;
        }
      }
    } catch {
      fail();
    }
    finish();
  };

  const onMessage = (messageEvent: { data: unknown }) => {
    if (disposed) {
      return;
    }

    const parsed = hostIncomingMessageSchema.safeParse(messageEvent.data);
    if (!parsed.success) {
      return;
    }

    if (parsed.data.type === HostMessageTypes.TaskRunLeaseResult) {
      const pending = pendingLeaseRequests.get(parsed.data.result.leaseRequestId);
      if (!pending) {
        return;
      }
      pendingLeaseRequests.delete(parsed.data.result.leaseRequestId);
      // 拒绝回执可携带冲突方；授予回执必须确实签给当前物理 Host，不能借用别人的租约。
      if (parsed.data.result.acquired && parsed.data.result.ownerHostId !== params.hostId) {
        pending.reject(new Error("Task run lease granted to a different host."));
        return;
      }
      pending.resolve(parsed.data.result);
      return;
    }

    if (parsed.data.type === HostMessageTypes.TaskOwnerCommandResult) {
      const pending = pendingOwnerCommands.get(parsed.data.result.commandRequestId);
      if (!pending) {
        return;
      }
      pendingOwnerCommands.delete(parsed.data.result.commandRequestId);
      pending.resolve(parsed.data.result);
      return;
    }

    if (parsed.data.type === HostMessageTypes.TaskOwnerCommandDeliver) {
      deliverOwnerCommand(parsed.data.command);
      return;
    }

    if (parsed.data.type === HostMessageTypes.TaskRealtimeDeliver) {
      // host typecheck 之前未覆盖 realtime bridge，schema 推导里 stream event payload 比
      // TaskRealtimeDeliveredEvent 合约更宽。这里在消息通过共享 schema 校验后收口到共享合约，
      // 保持 desktop continuous 与 web remote replayable 仍走同一条 delivery 边界。
      // 同时把 eventId 去重缓存限制在固定窗口内，避免异常高频 relay 把 host 内存线性吃满。
      const event = parsed.data.event as TaskRealtimeDeliveredEvent;
      if (!rememberEventId(event.eventId)) {
        return;
      }

      for (const listener of [...listeners]) {
        if (!listeners.has(listener)) continue;
        try {
          listener(event);
        } catch {
          // 同一个物理 Host 里的观察者互相隔离，不能让一个已摘下的窗口截断其余监听。
          logger.warn(undefined, "Realtime event listener failed.");
        }
      }
    }
  };

  params.parentPort.on("message", onMessage);

  return {
    hostId: params.hostId,
    deliveryKind: params.deliveryKind ?? "desktop_window",
    hasPendingWork: () => pendingLeaseRequests.size > 0 || pendingOwnerCommands.size > 0 || ownerDeliveries.size > 0,
    publish(event: TaskRealtimeEvent): void {
      if (disposed) {
        return;
      }
      params.parentPort.postMessage({
        type: HostResponseTypes.TaskRealtimePublish,
        event,
      });
    },
    acquireTaskRunLease(request): Promise<TaskRunLeaseResult> {
      if (disposed) {
        return Promise.reject(new Error("task realtime bridge disposed"));
      }
      const leaseRequestId = createUuid();
      // Main 会丢弃不符合共享信封的请求；不能让一条无回执的坏请求永久占住空闲屏障。
      const parsed = taskRunLeaseAcquireRequestSchema.safeParse({ ...request, leaseRequestId });
      if (!parsed.success) return Promise.reject(new Error("Invalid task run lease request."));
      return new Promise((resolve, reject) => {
        pendingLeaseRequests.set(leaseRequestId, { resolve, reject });
        try {
          params.parentPort.postMessage({
            type: HostResponseTypes.TaskRunLeaseAcquire,
            request: parsed.data,
          });
        } catch (error) {
          // 通道已关闭时没有后续回执，不能把失效请求一直保留到整个 Host 退出。
          pendingLeaseRequests.delete(leaseRequestId);
          reject(error);
        }
      });
    },
    releaseTaskRunLease(target): void {
      if (disposed) {
        return;
      }
      params.parentPort.postMessage({
        type: HostResponseTypes.TaskRunLeaseRelease,
        target,
      });
    },
    publishStreamOp(target, op): void {
      if (disposed) {
        return;
      }
      params.parentPort.postMessage({
        type: HostResponseTypes.TaskStreamOpPublish,
        target,
        op,
      });
    },
    requestOwnerCommand(command): Promise<TaskOwnerCommandResult> {
      if (disposed) {
        return Promise.reject(new Error("task realtime bridge disposed"));
      }
      const commandRequestId = createUuid();
      const parsed = taskOwnerCommandRequestSchema.safeParse({ ...command, commandRequestId });
      if (!parsed.success) return Promise.reject(new Error("Invalid task owner command."));
      return new Promise((resolve, reject) => {
        pendingOwnerCommands.set(commandRequestId, { resolve, reject });
        try {
          params.parentPort.postMessage({
            type: HostResponseTypes.TaskOwnerCommandRequest,
            command: parsed.data,
          });
        } catch (error) {
          pendingOwnerCommands.delete(commandRequestId);
          reject(error);
        }
      });
    },
    onDidReceiveEvent(listener): { dispose(): void } {
      if (disposed) {
        return { dispose: () => {} };
      }
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
    onDidReceiveOwnerCommand(listener): { dispose(): void } {
      if (disposed) {
        return { dispose: () => {} };
      }
      ownerCommandListeners.add(listener);
      return {
        dispose: () => {
          ownerCommandListeners.delete(listener);
        },
      };
    },
    publishOwnerCommandResult,
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      const error = new Error("task realtime bridge disposed");
      for (const pending of pendingLeaseRequests.values()) {
        pending.reject(error);
      }
      for (const pending of pendingOwnerCommands.values()) {
        pending.reject(error);
      }
      pendingLeaseRequests.clear();
      pendingOwnerCommands.clear();
      ownerDeliveries.clear();
      listeners.clear();
      ownerCommandListeners.clear();
      seenEventIds.clear();
      seenEventOrder.length = 0;
      params.parentPort.off("message", onMessage);
    },
  };
}
