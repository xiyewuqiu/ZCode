import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import type {
  TaskRealtimeHostDeliveryKind,
  TaskRunLeaseTarget,
  TaskStreamMirrorBatchEvent,
  TaskStreamMirrorPublishOp,
} from "@zcode/shared";

// 总线登记的物理对象。投递只读表结构，沿用原对象的 scope、在途计数和镜像水位。
type HostMessageListener = (message: unknown) => void;
type HostExitListener = () => void;

export interface RegisteredRealtimeHost {
  hostId: string;
  windowId: number;
  child: ElectronUtilityProcess;
  // 同一进程换窗、移除再加入工作区都要建立新投递代；其他工作区变更不影响本代。
  workspaceKeys: Map<string, symbol>;
  deliveryKind: TaskRealtimeHostDeliveryKind;
  activePosts: number;
  onMessage: HostMessageListener;
  onExit: HostExitListener;
}

export interface TaskRunLease extends TaskRunLeaseTarget {
  key: string;
  owner: RegisteredRealtimeHost;
  delivered: boolean;
}

export interface PendingStreamBatch {
  lease: TaskRunLease;
  missed: WeakMap<RegisteredRealtimeHost, symbol>;
  nextBatchSeq: number;
  nextOpSeq: number;
  pendingOps: TaskStreamMirrorPublishOp[];
  replay: TaskStreamMirrorBatchEvent[];
  replayBytes: number;
  replayUnavailable: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface TaskRealtimeBusLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}
