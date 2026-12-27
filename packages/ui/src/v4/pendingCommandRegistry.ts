// V4 已提交命令的 renderer 持久账本。
// 它只保存客户端恢复线索，不参与 conversation projection，也绝不能据此自动重放。
import {
  COMMAND_QUERY_UNAVAILABLE_REASON,
  commandPayloadSchemas,
  permissionGrantMode,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  CommandAck,
  CommandEnvelope,
  CommandPayloadMap,
  CommandsQueryParams,
  CommandsQueryResult,
  ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import {
  resolvePendingCommandWorkspaceKey,
  type PendingCommandClientContext,
} from "@/v4/pendingCommandWorkspace.js";
import { pendingCommandReplayFor, type PendingCommandReplay } from "@/v4/pendingCommandReplay.js";
import { logger } from "@/logger.js";
import { acceptComposerRecentReceipt, type FullAccessRecentReceipt } from "@/lib/composerRecent.js";
import {
  completePendingTaskDraft,
  markPendingTaskDraftCommand,
  releasePendingTaskDraftCommand,
  readPendingTaskDraft,
  readV4ComposerDraft,
  persistV4ComposerDraft,
  clearV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT,
} from "@/v4/composer/composerDraftStore.js";
export type { PendingCommandReplay } from "@/v4/pendingCommandReplay.js";

export type PendingCommandResolution =
  | "accepted"
  | "duplicate"
  | "authoritative"
  | "failed"
  | "discarded"
  | "outcomeUnknown";

export const PENDING_COMMAND_OUTCOME_UNKNOWN_REASON = "fault.command.outcomeUnknown" as const;

export const PENDING_COMMAND_TTL_MS = 24 * 60 * 60 * 1_000;
const STORAGE_KEY = "zcode-v4-pending-commands:v1";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type PendingCommandRecoveryReason = "discarded" | "outcomeUnknown";

export interface PendingCommandEntry {
  commandId: string;
  clientId: string;
  sessionId: string | null;
  issuedAt: number;
  expiresAt: number;
  replay: PendingCommandReplay;
  clientContext?: PendingCommandClientContext;
  recovery?: PendingCommandRecoveryReason;
  /** 只来自 CLI 丢弃回执；旧版仅有 discarded 的记录须重新查证。 */
  discardedDelivery?: "startNow";
  recoveryDismissed?: boolean;
}

export interface PendingCommandReplayRequest {
  type: "sendText" | "sendGoalCommand" | "compact" | "createSession";
  payload: Record<string, unknown>;
  sessionId: string | null;
  baseRevision?: number;
  clientContext?: PendingCommandClientContext;
}

export interface PendingCommandRegistryOptions {
  storage?: StorageLike;
  now?: () => number;
}

type QueryCommands = (params: CommandsQueryParams) => Promise<CommandsQueryResult>;

function browserStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function keyOf(sessionId: string | null, commandId: string): string {
  return JSON.stringify([sessionId, commandId]);
}

function clonePayload(payload: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
}

function isEntry(value: unknown): value is PendingCommandEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<PendingCommandEntry>;
  // 来源缺失的旧记录保持未绑定；已写入却损坏的 identity 不得退回同路径的本地工作区。
  const workspace = entry.clientContext?.workspace;
  if (workspace !== undefined && (
    !workspace || typeof workspace.workspacePath !== "string" || !workspace.workspacePath.trim() ||
    (workspace.workspaceIdentity != null && typeof workspace.workspaceIdentity !== "string")
  )) return false;
  const replay = entry.replay;
  if (!replay || typeof replay !== "object") return false;
  // localStorage 不受 TS 联合类型约束，不能把损坏的敏感命令当作可重放输入。
  if (replay.kind === "input") {
    if (!replay.payload || typeof replay.payload !== "object" || Array.isArray(replay.payload)) return false;
    if (replay.type === "createSession") {
      if (!replay.payload.firstInput) return false;
    } else if (replay.type === "createSelectionSideSession" || replay.type === "editUserQuery") {
      // 副屏裸创建也可能丢失 ACK。只在原父会话查原号，绝不作为普通输入重投。
      if (!entry.sessionId || typeof entry.sessionId !== "string" ||
          (replay.type === "editUserQuery" && replay.payload.replacementKind !== "createSelectionSideSession")) return false;
    } else if (replay.type !== "sendText" && replay.type !== "sendGoalCommand" && replay.type !== "compact") {
      return false;
    }
    if (!commandPayloadSchemas[replay.type].safeParse(replay.payload).success) return false;
  } else if (
    replay.kind !== "sensitiveDigest" || typeof replay.digest !== "string" || "payload" in replay ||
    (replay.type !== "resolveInteraction" && replay.type !== "respondWorkspaceHookReview" &&
      replay.type !== "toggleWorkspaceHookReviewItem" && replay.type !== "revokeWorkspaceHookTrust")
  ) return false;
  return (
    typeof entry.commandId === "string" && entry.commandId.length > 0 &&
    typeof entry.clientId === "string" &&
    (typeof entry.sessionId === "string" || entry.sessionId === null) &&
    Number.isFinite(entry.issuedAt) && Number.isFinite(entry.expiresAt)
  );
}

function isOutcomeUnknown(ack: CommandAck): boolean {
  return ack.status === "failed" && ack.reasonCode === PENDING_COMMAND_OUTCOME_UNKNOWN_REASON;
}

type SelectionSidePayload = CommandPayloadMap["createSelectionSideSession"] | {
  target: CommandPayloadMap["editUserQuery"]["target"];
  newText: string;
  replacementKind: "createSelectionSideSession";
};

function matchesSelectionSideIntent(entry: PendingCommandEntry, payload: SelectionSidePayload): boolean {
  const { replay } = entry;
  if (replay.kind !== "input") return false;
  if ("target" in payload) {
    if (replay.type !== "editUserQuery" || payload.replacementKind !== "createSelectionSideSession") return false;
    const stored = commandPayloadSchemas.editUserQuery.safeParse(replay.payload);
    return stored.success && stored.data.replacementKind === payload.replacementKind &&
      stored.data.target.entityId === payload.target.entityId && stored.data.target.rowId === payload.target.rowId &&
      stored.data.newText === payload.newText;
  }
  if (replay.type !== "createSelectionSideSession") return false;
  const stored = commandPayloadSchemas.createSelectionSideSession.safeParse(replay.payload);
  const requested = commandPayloadSchemas.createSelectionSideSession.safeParse(payload);
  return stored.success && requested.success &&
    JSON.stringify(stored.data.firstInput) === JSON.stringify(requested.data.firstInput);
}

function selectionSideReceipt(entry: PendingCommandEntry, ack: CommandAck) {
  const result = ack.result;
  if (ack.commandId !== entry.commandId || (ack.status !== "accepted" && ack.status !== "duplicate") ||
      result?.type !== "createSelectionSideSession" || !result.sessionId.trim() ||
      result.sessionId === entry.sessionId) return null;
  // durable child 可在首输入 admission 之前提交。仅命中原号的 input 才能清掉首输入。
  return { sessionId: result.sessionId, inputAccepted: result.input?.inputId === entry.commandId };
}

/** 横幅、候选列表与消费入口共用同一份证据；requestedDelivery 不是实际投递结果。 */
export function isReplayableDiscard(
  entry: PendingCommandEntry,
  now = Date.now(),
): entry is PendingCommandEntry & {
  replay: Extract<PendingCommandReplay, { kind: "input" }> & { type: PendingCommandReplayRequest["type"] };
} {
  if (entry.recovery !== "discarded" || entry.discardedDelivery !== "startNow" ||
      entry.recoveryDismissed || entry.expiresAt <= now || entry.replay.kind !== "input" ||
      entry.replay.type === "createSelectionSideSession" || entry.replay.type === "editUserQuery") return false;
  const workspaceKey = resolvePendingCommandWorkspaceKey(entry);
  if (!workspaceKey) return false;
  return entry.replay.type === "createSession"
    ? entry.replay.payload.workspaceId === workspaceKey && !!entry.replay.payload.firstInput
    : !!entry.sessionId;
}

/**
 * ACK、queue 与 transcript 曾分别维护临时状态；renderer 刷新或 ACK 丢失后，
 * UI 已清空但无法证明 CLI 是否 admission。这里把“待对账线索”先于上行持久化，并用
 * queue/guided/transcript sourceCommandId 或显式终态收口；registry 本身永远不产生权威事实。
 */
export class PendingCommandRegistry {
  private readonly storage: StorageLike | undefined;
  private readonly now: () => number;
  private readonly entries = new Map<string, PendingCommandEntry>();
  // 恢复状态切换会替换 entry；同一原始命令仍共享审批归属查询，不可借同键新命令复用。
  private readonly preparingGrant = new WeakMap<PendingCommandReplay, Promise<void>>();
  private revision = 0;
  private readonly listeners = new Set<() => void>();
  private readonly resolutionListeners = new Map<
    string,
    Set<(resolution: PendingCommandResolution) => void>
  >();
  // 当前进程内未携上下文登记的 Settings 审核，只允许原信封本人在发送前补上连接来源。
  private readonly unboundInteractions = new WeakMap<CommandEnvelope, PendingCommandEntry>();
  private readonly reconcileInFlight = new Map<string, {
    owner: object;
    observers: Map<AbortSignal, { release: () => void; isCurrent?: () => boolean }>;
    pending: Promise<void>;
  }>();

  constructor(options: PendingCommandRegistryOptions = {}) {
    this.storage = options.storage ?? browserStorage();
    this.now = options.now ?? Date.now;
    this.load();
  }

  readonly getRevision = (): number => this.revision;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  subscribeResolution(
    commandId: string,
    listener: (resolution: PendingCommandResolution) => void,
  ): () => void {
    const listeners = this.resolutionListeners.get(commandId) ?? new Set();
    listeners.add(listener);
    this.resolutionListeners.set(commandId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.resolutionListeners.get(commandId) === listeners) {
        this.resolutionListeners.delete(commandId);
      }
    };
  }

  record(
    envelope: CommandEnvelope,
    clientContext?: PendingCommandClientContext,
    resolveGrant?: () => Promise<FullAccessRecentReceipt>,
  ): PendingCommandEntry | null {
    this.pruneExpired();
    const replay = pendingCommandReplayFor(envelope);
    if (!replay) return null;
    const key = keyOf(envelope.sessionId, envelope.commandId);
    const existing = this.entries.get(key);
    if (existing) {
      // 同一 commandId 只能复用原提交。旧条目没有来源也不能在另一条连接上被认领。
      if (
        existing.clientId !== envelope.clientId || existing.issuedAt !== envelope.issuedAt ||
        existing.replay.type !== envelope.type || JSON.stringify(existing.replay) !== JSON.stringify(replay) ||
        resolvePendingCommandWorkspaceKey(existing) !== resolvePendingCommandWorkspaceKey({ replay, clientContext })
      ) throw new Error("fault.command.identityMismatch");
      return existing;
    }
    const entry: PendingCommandEntry = {
      commandId: envelope.commandId,
      clientId: envelope.clientId,
      sessionId: envelope.sessionId,
      issuedAt: envelope.issuedAt,
      // TTL 锚定首次登记时间；reload/reconcile 不得续期。
      expiresAt: this.now() + PENDING_COMMAND_TTL_MS,
      replay,
      ...(clientContext ? { clientContext } : {}),
    };
    this.entries.set(key, entry);
    if (replay.kind === "sensitiveDigest" && !clientContext?.workspace) {
      this.unboundInteractions.set(envelope, entry);
    }
    const composer = clientContext?.composer;
    // 首发恢复线索必须先持久化；失败时拒绝上行，不能留下无法查询的待发送身份。
    if (!this.commit() && composer?.draftId) {
      this.entries.delete(key);
      throw new Error("composer.draft-storage-unavailable");
    }
    try {
      if (composer?.draftId)
        markPendingTaskDraftCommand(
          composer.scope,
          composer.draftId,
          envelope.commandId,
          envelope.sessionId,
        );
    } catch (error) {
      this.entries.delete(key);
      this.commit();
      throw error;
    }
    if (resolveGrant) {
      // 先登记命令，再并行查询归属。慢查询只影响偏好，不推迟工具审批或错误提示。
      const ready = Promise.resolve()
        .then(resolveGrant)
        .then((grant) => {
          const current = this.entries.get(key);
          if (current?.replay !== replay) return;
          current.clientContext = { ...current.clientContext, fullAccess: grant };
          this.commit();
        })
        .catch((error) => {
          logger.warn("[v4-interaction] 未能确定项目归属，跳过权限偏好记录", {
            commandId: envelope.commandId,
            error,
          });
        })
        .finally(() => this.preparingGrant.delete(replay));
      this.preparingGrant.set(replay, ready);
    }
    return entry;
  }

  bindInteractionWorkspace(
    envelope: CommandEnvelope,
    workspace: NonNullable<PendingCommandClientContext["workspace"]>,
  ): void {
    const entry = this.unboundInteractions.get(envelope);
    if (!entry || this.entries.get(keyOf(envelope.sessionId, envelope.commandId)) !== entry) return;
    this.unboundInteractions.delete(envelope);
    entry.clientContext = { ...entry.clientContext, workspace };
    this.commit();
  }

  list(sessionId: string | null): readonly PendingCommandEntry[] {
    this.pruneExpired();
    return [...this.entries.values()]
      .filter((entry) => entry.sessionId === sessionId)
      .sort((left, right) => left.issuedAt - right.issuedAt);
  }

  findCommand(commandId: string): PendingCommandEntry | undefined {
    return [...this.entries.values()].find((entry) => entry.commandId === commandId);
  }

  // 随每个流式帧调用：直接遍历，不为一次存在性判断复制条目数组。
  private hasEntriesForSession(sessionId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  listRecoverable(sessionId: string | null): readonly PendingCommandEntry[] {
    // React 在 render 中读取；不能在这里 prune/commit 并同步通知另一个 pane。
    const now = this.now();
    return [...this.entries.values()]
      .filter((entry) => entry.sessionId === sessionId && !entry.recoveryDismissed &&
        (entry.recovery === "outcomeUnknown"
          ? entry.expiresAt > now || this.ownsPendingDraft(entry)
          : isReplayableDiscard(entry, now)))
      .sort((left, right) => left.issuedAt - right.issuedAt);
  }

  settle(sessionId: string | null, commandId: string): void {
    if (!this.entries.delete(keyOf(sessionId, commandId))) return;
    this.resolutionListeners.delete(commandId);
    this.commit();
  }

  rejectCommand(sessionId: string | null, commandId: string): void {
    const entry = this.entries.get(keyOf(sessionId, commandId));
    if (!entry || entry.recovery === "outcomeUnknown") return;
    this.rejectComposer(entry);
    this.settle(sessionId, commandId);
  }

  dismissRecovery(sessionId: string | null, commandId: string): void {
    const key = keyOf(sessionId, commandId);
    const entry = this.entries.get(key);
    if (!entry?.recovery || entry.recoveryDismissed) return;
    // 关闭只改展示，保留对象身份，避免正在返回的权威确证被误判成旧批次。
    entry.recoveryDismissed = true;
    this.commit();
  }

  applyAck(envelope: CommandEnvelope, ack: CommandAck): void {
    const entry = this.entries.get(keyOf(envelope.sessionId, envelope.commandId));
    if (!entry || entry.clientId !== envelope.clientId || entry.replay.type !== envelope.type ||
      entry.issuedAt !== envelope.issuedAt) return;
    this.applyResult(entry, ack, true);
  }

  /** 只有明确来自当前用户操作的回执才能消费副屏线索。重连只读对账不能替用户打开或再创建。 */
  async recoverSelectionSideSession({ workspaceKey, sessionId, payload, query, isCurrent }: {
    workspaceKey: string;
    sessionId: string;
    payload: SelectionSidePayload;
    query: QueryCommands;
    isCurrent: () => boolean;
  }): Promise<{ sessionId: string; inputAccepted: boolean } | null> {
    if (!workspaceKey || !sessionId || !isCurrent()) throw new Error("session.access.unavailable");
    const matches = this.list(sessionId).filter((entry) =>
      resolvePendingCommandWorkspaceKey(entry) === workspaceKey && matchesSelectionSideIntent(entry, payload));
    const entry = matches[0];
    if (!entry) return null;
    // 同一动作若已有多条未决旧账，不能按时间挑一个 child 或再发送。只查原父命令。
    if (matches.length !== 1) throw new Error(PENDING_COMMAND_OUTCOME_UNKNOWN_REASON);
    const { commandId } = entry;
    const result = await query({ commands: [{ sessionId, commandId }] });
    const current = this.entries.get(keyOf(sessionId, commandId));
    if (!isCurrent() || !current || current.replay !== entry.replay || current.expiresAt <= this.now()) {
      throw new Error("fault.subscription.notOwned");
    }
    const item = result.results[0];
    if (result.results.length !== 1 || !item || item.key.sessionId !== sessionId ||
        item.key.commandId !== commandId || item.result === "unknown" ||
        item.result.commandId !== commandId || item.result.reasonCode === COMMAND_QUERY_UNAVAILABLE_REASON) {
      throw new Error(PENDING_COMMAND_OUTCOME_UNKNOWN_REASON);
    }
    const receipt = selectionSideReceipt(current, item.result);
    this.applyResult(current, item.result, true);
    if (!receipt) throw new Error(item.result.reasonCode ?? PENDING_COMMAND_OUTCOME_UNKNOWN_REASON);
    return receipt;
  }

  private applyResult(entry: PendingCommandEntry, ack: CommandAck, userAction = false): void {
    if (entry.commandId !== ack.commandId || ack.reasonCode === COMMAND_QUERY_UNAVAILABLE_REASON) return;
    // 未知优先于命令特有结果，不能据此释放草稿、写偏好、重放或丢弃副屏线索。
    if (isOutcomeUnknown(ack)) {
      if (entry.recovery === "outcomeUnknown") return;
      this.markRecovery(entry, "outcomeUnknown");
      // 普通 composer 只认终态；首发目录退出等待后仍保留锁，继续接收后续确证。
      if (this.ownsPendingDraft(entry)) this.notifyResolution(entry.commandId, "outcomeUnknown");
      return;
    }
    if (entry.replay.type === "createSelectionSideSession" || entry.replay.type === "editUserQuery") {
      const receipt = selectionSideReceipt(entry, ack);
      const needsInput = entry.replay.type === "editUserQuery" || !!entry.replay.payload.firstInput;
      if (receipt && (!needsInput || receipt.inputAccepted)) {
        if (userAction) this.settle(entry.sessionId, entry.commandId);
        else if (entry.recovery) this.clearRecovery(entry);
      } else if (entry.recovery !== "outcomeUnknown" && (ack.status === "rejected" || ack.status === "stale" ||
          ack.status === "noop" || (ack.result?.type === "editUserQuery" && ack.result.disposition === "blocked"))) {
        this.settle(entry.sessionId, entry.commandId);
      } else {
        // child 已持久化后仍可能绑定失败；旧 edit fork 或 child-only 都不能证明首输入被接纳。
        this.markRecovery(entry, "outcomeUnknown");
      }
      return;
    }
    if (entry.replay.kind === "input" && entry.replay.type === "createSession" &&
        (ack.status === "accepted" || ack.status === "duplicate")) {
      // 新端在首次构造信封时已固定会话号；不能因错键 ACK 把草稿交给另一个会话。
      const expected = entry.sessionId ?? entry.replay.payload.sessionId;
      if (ack.result?.type !== "createSession" || (expected && expected !== ack.result.sessionId)) return;
    }
    // 迟到的丢弃/失败不能把未知副作用降为可重发。只接受后续确证或权威投影。
    if (entry.recovery === "outcomeUnknown" && ack.status !== "accepted" && ack.status !== "duplicate") return;
    if (entry.replay.kind === "sensitiveDigest") {
      void this.settleSensitive(entry, ack);
      return;
    }
    entry = this.remapCreatedSession(entry, ack);
    if (ack.status === "accepted" || ack.status === "duplicate") {
      this.clearRecovery(entry);
      if (!this.acceptComposer(entry)) return;
      this.notifyResolution(entry.commandId, ack.status);
      return;
    }
    if (ack.status === "failed" && ack.reasonCode === "fault.command.inputDiscardedOnRestart") {
      // 旧端只有 reasonCode，不能把缺失的 delivery 猜成 startNow，更不能因此释放首发草稿。
      if (ack.result?.type !== "inputDisposition") return;
      if (ack.result.delivery === "startNow") {
        this.rejectComposer(entry);
        this.markRecovery(entry, "discarded");
        this.notifyResolution(entry.commandId, "failed");
        return;
      }
      if (ack.result.delivery !== "queue" && ack.result.delivery !== "guide") return;
    }
    this.rejectComposer(entry);
    // 同步结算回调可以登记新命令；先摘原对象，不能在通知后再按键删除。
    this.entries.delete(keyOf(entry.sessionId, entry.commandId));
    this.notifyResolution(entry.commandId,
      ack.reasonCode === "fault.command.inputDiscardedOnRestart" ? "discarded" : "failed");
    this.commit();
  }

  applyQuery(result: CommandsQueryResult, workspaceKey: string): void {
    this.applyQueryItems(result, workspaceKey);
  }

  private applyQueryItems(
    result: CommandsQueryResult,
    workspaceKey: string,
    requested?: ReadonlyMap<string, PendingCommandEntry>,
    isCurrent?: () => boolean,
  ): void {
    if (!workspaceKey) return;
    // 同键多条（包括 unknown 和确定结果混排）不能按数组顺序任选一条来授权重发。
    const unique = new Map<string, CommandsQueryResult["results"][number] | null>();
    for (const item of result.results) {
      const key = keyOf(item.key.sessionId, item.key.commandId);
      unique.set(key, unique.has(key) ? null : item);
    }
    for (const [key, item] of unique) {
      if (isCurrent && !isCurrent()) return;
      if (!item || item.result === "unknown" || item.result.commandId !== item.key.commandId) continue;
      const entry = this.entries.get(key);
      // 只接受发起端的原对象，ACK、投影或再次登记均会使先前批次失效。
      // 迟到查询不能凭另一会话号改写首发归属，也不能续期已过期的普通命令。
      if (!entry || (requested && requested.get(key) !== entry)) continue;
      if (entry.expiresAt <= this.now() && !this.ownsPendingDraft(entry)) continue;
      if (resolvePendingCommandWorkspaceKey(entry) !== workspaceKey) continue;
      this.applyResult(entry, item.result);
    }
  }

  reconcileSnapshot(snapshot: ConversationSnapshot, workspaceKey: string): void {
    if (!workspaceKey || !this.hasEntriesForSession(snapshot.sessionId)) return;
    // 不按 commandId 广播未命中的行：同名会话存在于不同 Host，单凭一个监听器
    // 不能证明它属于这份快照。只索引待对账线索，不复制整个历史的命令集合。
    const candidates = new Map<string, PendingCommandEntry>();
    for (const entry of this.entries.values()) {
      // 父会话的行不证明副屏首输入，尤其编辑裁剪期间的失败/中断 header 不能冒充 child 回执。
      if (entry.sessionId === snapshot.sessionId && entry.replay.kind === "input" &&
          entry.replay.type !== "createSelectionSideSession" && entry.replay.type !== "editUserQuery" &&
          resolvePendingCommandWorkspaceKey(entry) === workspaceKey) {
        candidates.set(entry.commandId, entry);
      }
    }
    if (!candidates.size) return;
    let changed = false;
    const confirm = (commandId: string | undefined, clientId?: string) => {
      if (!commandId) return;
      const entry = candidates.get(commandId);
      if (!entry || (clientId !== undefined && entry.clientId !== clientId)) return;
      candidates.delete(commandId);
      const key = keyOf(snapshot.sessionId, commandId);
      if (this.entries.get(key) !== entry || !this.acceptComposer(entry)) return;
      // 先撤原条目再通知；同步回调新登记的同键命令不得被旧批次删除。
      if (this.entries.get(key) !== entry) return;
      this.entries.delete(key);
      changed = true;
      this.notifyResolution(commandId, "authoritative");
    };
    for (const item of snapshot.queue.items) confirm(item.sourceCommandId, item.clientId);
    for (const row of snapshot.rows.window) {
      if (!candidates.size) break;
      if (row.kind === "userInput" && row.origin === "realUser") {
        confirm(row.sourceCommandId, row.clientId);
      } else if (
        (row.kind === "timelineMarker" && row.marker.type === "compact") ||
        (row.kind === "turnHeader" && (row.state === "failed" || row.state === "completedInterrupted"))
      ) {
        confirm(row.sourceCommandId);
      }
    }
    if (changed) this.commit();
  }

  private async settleSensitive(entry: PendingCommandEntry, ack: CommandAck): Promise<void> {
    const resolved = ack.result?.type === "resolveInteraction" ? ack.result.resolvedBy : undefined;
    if (
      (ack.status === "accepted" || ack.status === "duplicate") &&
      resolved?.clientId === entry.clientId
    ) {
      const preparing = this.preparingGrant.get(entry.replay);
      if (preparing) {
        await preparing;
        // ACK 和 query 可同时确认同一命令，清账之后不再回写。
        if (this.entries.get(keyOf(entry.sessionId, entry.commandId)) !== entry) return;
      }
      const grant = entry.clientContext?.fullAccess;
      if (
        grant &&
        permissionGrantMode(resolved.optionId) === grant.mode &&
        !acceptComposerRecentReceipt(grant, this.storage)
      )
        return;
    }
    this.settle(entry.sessionId, entry.commandId);
  }

  private acceptComposer(entry: PendingCommandEntry): boolean {
    const composer = entry.clientContext?.composer;
    if (!composer) return true;
    if (!acceptComposerRecentReceipt(composer, this.storage)) return false;
    try {
      if (composer.draftId && this.ownsPendingDraft(entry)) {
        const workspace = entry.clientContext?.workspace;
        if (!workspace || !entry.sessionId) return false;
        const draft = readV4ComposerDraft(
          workspace.workspacePath,
          workspace.workspaceIdentity,
          V4_DRAFT_SCOPE_ROOT,
          composer.scope,
        );
        // 首发期间可能已经切走；下一条输入仍归该 session，不能遗留给下一份任务目录。
        // 传输失败恢复的原文已被权威接纳，应清除而不是再次放入正式会话输入框。
        if (draft && entry.replay.kind === "input") {
          const payload = entry.replay.payload;
          const sentText =
            composer.submittedText ??
            (entry.replay.type === "createSession"
              ? (payload.firstInput as { text?: string } | undefined)?.text
              : (payload.displayText ?? payload.text));
          if (
            draft.text !== sentText &&
            !readV4ComposerDraft(
              workspace.workspacePath,
              workspace.workspaceIdentity,
              entry.sessionId,
            ) &&
            !persistV4ComposerDraft(
              workspace.workspacePath,
              workspace.workspaceIdentity,
              entry.sessionId,
              draft,
            )
          )
            return false;
        }
        if (
          !clearV4ComposerDraft(
            workspace.workspacePath,
            workspace.workspaceIdentity,
            V4_DRAFT_SCOPE_ROOT,
            composer.scope,
          )
        )
          return false;
        completePendingTaskDraft(composer.scope, composer.draftId);
      }
      return true;
    } catch {
      return false;
    }
  }

  private rejectComposer(entry: PendingCommandEntry): void {
    const composer = entry.clientContext?.composer;
    if (composer?.draftId)
      releasePendingTaskDraftCommand(composer.scope, composer.draftId, entry.commandId);
  }

  reconcileSession(
    sessionId: string | null,
    query: QueryCommands,
    workspaceKey?: string,
    scope?: {
      owner: object;
      signal: AbortSignal;
      sourceSessionId?: string;
      draftCommandId?: string;
      isCurrent?: () => boolean;
    },
  ): Promise<void> {
    if (!workspaceKey || scope?.signal.aborted || scope?.isCurrent?.() === false) return Promise.resolve();
    // 三参首发预查属于各自草稿，调用方没有共享订阅代。不能让后一个 pane 的查询
    // 抢掉前一个 pane 的结算权；layer 在 RPC 返回时核对连接，原条目身份防重复结算。
    if (!scope) return this.runReconcile(sessionId, query, workspaceKey, () => true);
    // 首发与已订阅的查询可能同时命中 null 桶；命令号只隔离草稿，不代替来源 session。
    const { draftCommandId } = scope;
    const inFlightKey = JSON.stringify([workspaceKey, sessionId, scope.sourceSessionId ?? sessionId, draftCommandId]);
    const existing = this.reconcileInFlight.get(inFlightKey);
    const owner = scope.owner;
    // 只在原投影代内共享。持有发起者的 isCurrent 会使 A 卸载时连 B 的结果一起作废。
    type Observers = Map<AbortSignal, { release: () => void; isCurrent?: () => boolean }>;
    const observe = (observers: Observers) => {
      const { signal, isCurrent } = scope;
      if (observers.has(signal)) return;
      const release = () => {
        observers.delete(signal);
        if (!observers.size && this.reconcileInFlight.get(inFlightKey)?.observers === observers) {
          this.reconcileInFlight.delete(inFlightKey);
        }
      };
      observers.set(signal, { release, isCurrent });
      signal.addEventListener("abort", release, { once: true });
    };
    if (existing?.owner === owner) {
      observe(existing.observers);
      return existing.pending;
    }
    const observers: Observers = new Map();
    observe(observers);
    const ownsFlight = () => this.reconcileInFlight.get(inFlightKey)?.observers === observers;
    const isCurrent = () => {
      if (!ownsFlight()) return false;
      for (const observer of observers.values()) {
        if (observer.isCurrent?.() !== false) return true;
      }
      return false;
    };
    const originalDraft = draftCommandId ? this.entries.get(keyOf(sessionId, draftCommandId)) : undefined;
    const pending = Promise.resolve()
      .then(() => this.runReconcile(sessionId, query, workspaceKey, isCurrent, draftCommandId))
      .finally(() => {
        // 刷新后原命令仍未知才补通知；新转为未知由 applyResult 通知，换工作区或换条目不结算。
        // 订阅时立即通知会让 pane 在查询发出前就卸载并 abort，这里不解锁草稿。
        if (originalDraft?.recovery === "outcomeUnknown" && isCurrent() &&
            this.entries.get(keyOf(sessionId, originalDraft.commandId)) === originalDraft &&
            resolvePendingCommandWorkspaceKey(originalDraft) === workspaceKey && this.ownsPendingDraft(originalDraft)) {
          this.notifyResolution(originalDraft.commandId, "outcomeUnknown");
        }
        for (const [signal, observer] of observers) signal.removeEventListener("abort", observer.release);
        observers.clear();
        if (ownsFlight()) this.reconcileInFlight.delete(inFlightKey);
      });
    this.reconcileInFlight.set(inFlightKey, { owner, observers, pending });
    return pending;
  }

  consumeReplay(key: {
    sessionId: string | null;
    commandId: string;
  }): PendingCommandReplayRequest | null {
    const entry = this.entries.get(keyOf(key.sessionId, key.commandId));
    // UI 按钮不是权限边界。只允许尚未关闭、未过期的显式 discarded 输入消费一次；
    // 在途、已接纳待投影、旧 unknown、结果未知与敏感摘要均不产生新的 commandId。
    if (!entry || !isReplayableDiscard(entry, this.now())) return null;
    const request: PendingCommandReplayRequest = {
      type: entry.replay.type,
      payload: clonePayload(entry.replay.payload),
      // 旧 ACK 可能已将首发映射至真实会话；人工重发仍是新的全局创建命令。
      sessionId: entry.replay.type === "createSession" ? null : entry.sessionId,
      ...(entry.replay.baseRevision !== undefined
        ? { baseRevision: entry.replay.baseRevision }
        : {}),
      ...(entry.clientContext ? { clientContext: entry.clientContext } : {}),
    };
    // Bug 原因：首发 admission 已持久化旧会话，确认重发沿用旧 ID 会被 CLI 拒绝。
    // 只在用户确认生成新命令时去掉 ID；同命令重试仍保留原信封，也兼容旧恢复记录。
    if (request.type === "createSession") delete request.payload.sessionId;
    // 用户已确认以新 commandId 重发，旧 discarded 线索在本地完成收口。
    this.rejectComposer(entry);
    this.settle(entry.sessionId, entry.commandId);
    return request;
  }

  private async runReconcile(
    sessionId: string | null,
    query: QueryCommands,
    workspaceKey: string | undefined,
    isCurrent: () => boolean,
    draftCommandId?: string,
  ): Promise<void> {
    // 已有会话和 null bucket 一样可能跨 Host 重名。旧 createSession 可由原 payload
    // 解析来源；其他缺少来源的历史线索只能等原 ACK 或过期，不能向所有 Agent 广播查询。
    if (!workspaceKey || !isCurrent()) return;
    const entries = this.list(sessionId).filter(
      (entry) => (draftCommandId === undefined || entry.commandId === draftCommandId) &&
        resolvePendingCommandWorkspaceKey(entry) === workspaceKey,
    );
    for (let offset = 0; offset < entries.length; offset += 64) {
      if (!isCurrent()) return;
      const batch = entries.slice(offset, offset + 64).filter(
        (entry) => this.entries.get(keyOf(entry.sessionId, entry.commandId)) === entry,
      );
      if (!batch.length) continue;
      const requested = new Map(batch.map((entry) => [keyOf(entry.sessionId, entry.commandId), entry]));
      const result = await query({
        commands: batch.map((entry) => ({
          sessionId: entry.sessionId,
          commandId: entry.commandId,
        })),
      });
      if (!isCurrent()) return;
      this.applyQueryItems(result, workspaceKey, requested, isCurrent);
    }
  }

  private markRecovery(entry: PendingCommandEntry, recovery: PendingCommandRecoveryReason): void {
    const discardedDelivery = recovery === "discarded" ? "startNow" : undefined;
    if (entry.recovery === recovery && entry.discardedDelivery === discardedDelivery) return;
    this.entries.set(keyOf(entry.sessionId, entry.commandId), {
      ...entry,
      recovery,
      discardedDelivery,
      recoveryDismissed: entry.recovery === recovery && !!entry.recoveryDismissed,
    });
    this.commit();
  }

  private clearRecovery(entry: PendingCommandEntry): void {
    // 本地草稿交接即使失败，也不能让已经确认的命令继续出现在重发入口。
    // 更换对象使此前捕获的对账批次失效；无恢复标记时不必触发持久化和渲染。
    const { recovery, recoveryDismissed, discardedDelivery, ...settled } = entry;
    this.entries.set(keyOf(entry.sessionId, entry.commandId), settled);
    if (recovery || recoveryDismissed || discardedDelivery) this.commit();
  }

  private remapCreatedSession(entry: PendingCommandEntry, ack: CommandAck): PendingCommandEntry {
    if (
      entry.replay.kind !== "input" ||
      entry.replay.type !== "createSession" ||
      (ack.status !== "accepted" && ack.status !== "duplicate") ||
      ack.result?.type !== "createSession" ||
      entry.sessionId === ack.result.sessionId
    ) {
      return entry;
    }
    this.entries.delete(keyOf(entry.sessionId, entry.commandId));
    const remapped = { ...entry, sessionId: ack.result.sessionId };
    this.entries.set(keyOf(remapped.sessionId, remapped.commandId), remapped);
    this.commit();
    return remapped;
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const value of parsed) {
        if (isEntry(value)) {
          this.entries.set(keyOf(value.sessionId, value.commandId), value);
        }
      }
      this.pruneExpired();
    } catch {
      // storage 损坏不能阻断聊天；丢弃的是客户端恢复线索，不影响 CLI 权威事实。
      this.entries.clear();
    }
  }

  private ownsPendingDraft(entry: PendingCommandEntry): boolean {
    const composer = entry.clientContext?.composer;
    if (!composer?.draftId) return false;
    const draft = readPendingTaskDraft(composer.scope);
    // 同一目录可在明确拒绝后重新提交；旧命令的回执不能消费新命令锁定的草稿。
    return draft?.draftId === composer.draftId && draft.commandId === entry.commandId;
  }

  private pruneExpired(): void {
    const now = this.now();
    let changed = false;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now && !this.ownsPendingDraft(entry)) {
        this.entries.delete(key);
        this.resolutionListeners.delete(entry.commandId);
        changed = true;
      }
    }
    if (changed) this.commit();
  }

  private commit(): boolean {
    let written = Boolean(this.storage);
    if (this.storage) {
      try {
        if (this.entries.size === 0) {
          this.storage.removeItem(STORAGE_KEY);
        } else {
          this.storage.setItem(STORAGE_KEY, JSON.stringify([...this.entries.values()]));
        }
      } catch {
        // 普通命令保持原有内存降级；首发目录交接由 record 检查写入结果。
        written = false;
      }
    }
    this.revision += 1;
    for (const listener of this.listeners) listener();
    return written;
  }

  private notifyResolution(commandId: string, resolution: PendingCommandResolution): void {
    const listeners = this.resolutionListeners.get(commandId);
    if (!listeners) return;
    if (resolution !== "outcomeUnknown") this.resolutionListeners.delete(commandId);
    for (const listener of [...listeners]) listener(resolution);
  }
}

export const pendingCommandRegistry = new PendingCommandRegistry();
