import type { SessionId, TurnId, TurnSteerResult } from "@zcode/contracts";

// 重导出同样会建立依赖边。这里仅声明契约，实际注册、结算和索引构造由 runtime.ts 提供。
export interface FileTouchWorkspace {
  workspaceDirectory: string;
  workspaceIdentity?: string;
  workspacePath?: string;
  remoteSessionId?: string;
  exchangeRoot?: string;
}

export interface FileTouchLineRange {
  end: number;
  start: number;
}

export interface FileTouchMutation {
  path: string;
  /** 新文件侧的闭区间；空数组代表范围未知。 */
  ranges: FileTouchLineRange[];
  toolName: string;
  intent?: string;
}

export interface FileTouchTarget {
  parentSessionId?: SessionId;
  sessionId: SessionId;
  /** 附加边界归本地会话自己，不得由第一个注册到工作区的会话决定。 */
  executionRoot?: string;
  canRead?(paths: readonly string[]): Promise<boolean>;
  /** 只读模式能订阅本地快照失效，但不得发信号或接收写告警。 */
  canEdit?(): boolean;
  /** 只捕获本地条目的代；索引既不读取正文，也不负责生成或恢复读取状态。 */
  captureReadEvidence?(path: string): (() => void) | undefined;
  currentTurn?(): TurnId | undefined;
  isCurrent?(): boolean;
  steer(input: string, expectedTurnId?: TurnId): Promise<TurnSteerResult>;
  onFailure?(error: unknown): void;
}

export interface FileTouchConflict {
  intent?: string;
  overlaps: FileTouchLineRange[];
  path: string;
  sessionId: SessionId;
  toolName: string;
}

export interface FileTouchInput {
  mutations: readonly FileTouchMutation[];
  readPaths?: readonly string[];
  sessionId: SessionId;
}

export interface FileTouchIndexOptions {
  workspace?: FileTouchWorkspace;
  now?: () => number;
  coalesceMs?: number;
  onDeliveryError?: (error: unknown, targetSessionId: SessionId) => void;
}

export interface FileTouchIndex {
  registerSession(handle: FileTouchTarget): () => void;
  unregisterSession(sessionId: SessionId): void;
  record(input: FileTouchInput, expectedTarget?: FileTouchTarget): Promise<void>;
  noteTouches(input: FileTouchInput): FileTouchConflict[];
  synchronize(): Promise<void>;
  flush(): Promise<number>;
  dispose(): void;
  sessionCount(): number;
}

export interface FileTouchSettlementTurn {
  turnId: TurnId;
  toolDisallowlist?: readonly string[];
}
