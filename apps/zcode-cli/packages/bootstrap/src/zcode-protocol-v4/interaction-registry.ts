// 反向 RPC 与 V4 命令共享同一登记；旧 RPC 的完成、撤销和倒计时都按登记引用裁决。
// 仅 broker 负责具体应答映射。旧协议目录依赖 V4，不能反向引用。
import { AsyncLocalStorage } from "node:async_hooks";
import { ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV } from "@zcode/shared";

export type V4InteractionAnswer = {
  optionId?: string;
  freeText?: string;
  // （elicitation 回执收敛，与 shared command.ts resolveInteraction
  // answer 同步）：action 存在时 broker 按 accept/decline/cancel 精确映射，
  // content 直传旧 userInput response 的 content 语义（多题答案/注解无损）。
  action?: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
};

export const ASK_USER_QUESTION_HIDDEN_GRACE_MS = 60_000;
export const ASK_USER_QUESTION_AUTO_RESOLUTION_MS = 300_000;
const SETTLED_INTERACTION_RETENTION_MS = 300_000;
const MAX_SETTLED_INTERACTIONS = 512;
export interface V4InteractionRegistryOptions {
  hiddenGraceMs?: number;
  autoResolutionMs?: number;
  now?: () => number;
}

export function resolveV4InteractionRegistryOptionsFromEnv(
  env: NodeJS.ProcessEnv,
): V4InteractionRegistryOptions | undefined {
  if (env.ZCODE_ENV !== "test") return undefined;
  const rawScale = env[ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV]?.trim();
  if (!rawScale) return undefined;
  const scale = Number(rawScale);
  if (!Number.isFinite(scale) || scale < 1 || scale > 1_000) {
    throw new Error(`${ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV} must be between 1 and 1000`);
  }
  return {
    hiddenGraceMs: Math.max(1, Math.round(ASK_USER_QUESTION_HIDDEN_GRACE_MS / scale)),
    autoResolutionMs: Math.max(1, Math.round(ASK_USER_QUESTION_AUTO_RESOLUTION_MS / scale)),
  };
}

export type V4InteractionAutoResolution =
  | {
      state: "hiddenGrace" | "visibleCountdown";
      startedAt: number;
      visibleAt: number;
      deadlineAt: number;
    }
  | {
      state: "snoozed";
      startedAt: number;
      snoozedAt: number;
    };

export type V4InteractionResolution =
  | { status: "resolved" }
  | { status: "alreadyResolved" }
  | {
      status: "rejected";
      reasonCode:
        | "fault.command.interactionRejected.sessionMismatch"
        | "fault.command.interactionRejected.ownerMismatch"
        | "fault.command.interactionRejected.turnMismatch"
        | "fault.command.interactionRejected.expired"
        | "fault.command.interactionRejected.cancelled"
        | "fault.command.interactionRejected.fullAccessPending"
        | "fault.command.interactionRejected.pluginDiscoveryUiRequired";
    };

export type V4InteractionRejectionReason = Extract<
  V4InteractionResolution,
  { status: "rejected" }
>["reasonCode"];

export interface V4InteractionResolveContext {
  sessionId?: string | null;
  clientId?: string | null;
  turnId?: string | null;
  pluginDiscoveryUi?: boolean;
}

export interface V4InteractionRegistrationOptions {
  sessionId: string;
  /** The turn that owns this approval. Missing means a legacy session-scoped interaction. */
  turnId?: string;
  /** The client that owns the approval card. `ownerId`/`owner` are compatibility aliases for embedders. */
  ownerClientId?: string;
  ownerId?: string;
  owner?: string;
  /** Absolute CLI-clock expiry. Expired entries are removed and cannot be answered. */
  expiresAt?: number;
  /** Direct callers can bind cancellation without keeping a second registry of disposers. */
  signal?: AbortSignal;
  kind: "askUserQuestion" | "pluginInstall" | "other";
  fullAccess?: (mode: "guarded" | "yolo") => Promise<void>;
  toolCallId?: string;
  isCurrent?: () => boolean;
  restoreAutoResolution?: () => Promise<V4InteractionAutoResolution | undefined>;
  initialAutoResolution?: V4InteractionAutoResolution;
  onAutoResolutionUpdated?: (state: V4InteractionAutoResolution) => void | Promise<void>;
}

interface RegisteredInteraction {
  /** broker 侧回调：把 v4 answer 映射成对应 schema 的应答并 resolve 反向请求。 */
  resolve: (answer: V4InteractionAnswer) => void;
  options?: V4InteractionRegistrationOptions;
  generation: symbol;
  signal: AbortSignal;
  phase: "replacing" | "restoring" | "ready";
  autoResolution?: V4InteractionAutoResolution;
  fullAccessPending?: PromiseWithResolvers<V4InteractionResolution>;
  /** 授权失败才允许同代已到达的 RPC 收口；成功、撤销和换代均丢弃它。 */
  afterGrantFailure?: () => void;
  onRevoked?: (reason: "cancelled" | "expired") => void;
  /** AskUserQuestion 注册时固化的计时资格。关闭后永久置 false，重新开启不会追溯旧问题。 */
  autoResolutionEligible: boolean;
  visibleTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  expirationTimer?: ReturnType<typeof setTimeout>;
  abortListener?: () => void;
}

interface SettledInteraction {
  generation: symbol;
  status: "resolved" | "cancelled" | "expired";
  sessionId?: string;
  turnId?: string;
  ownerClientId?: string;
  kind?: V4InteractionRegistrationOptions["kind"];
  settledAt: number;
}

function ownerOf(options?: V4InteractionRegistrationOptions): string | undefined {
  return options?.ownerClientId ?? options?.ownerId ?? options?.owner;
}

function rejectedLifecycle(status: "cancelled" | "expired"): V4InteractionResolution {
  return { status: "rejected", reasonCode: `fault.command.interactionRejected.${status}` };
}

interface LegacyCompletion {
  status: SettledInteraction["status"];
  deliver: () => void;
}

export class V4InteractionRegistry {
  private readonly pending = new Map<string, RegisteredInteraction>();
  private readonly draining = new Set<{ sessionId: string }>();
  /**
   * 保留短暂的结算 tombstone。仅靠 pending Map 无法区分「未知/重复」与「旧 owner 或
   * 旧 turn 的迟到回复」；短 tombstone 让后者可以拒绝，同时不改变未知 ID 的幂等 no-op 语义。
   */
  private readonly settled = new Map<string, SettledInteraction>();
  private readonly queuesBySession = new Map<string, string[]>();
  private readonly hiddenGraceMs: number;
  private readonly autoResolutionMs: number;
  private readonly now: () => number;
  private askUserQuestionAutoResolutionEnabled = true;
  private interactionPreferenceCommandApplied = false;
  private connection = new AbortController();
  private readonly ingress = new AsyncLocalStorage<{
    signal: AbortSignal;
    interactionId?: string;
    generation?: symbol;
    refused?: boolean;
    turnId?: string;
  }>();

  /** 只有 stdio server 在挂载和关闭 sink 时推进连接代，不能把某个应答端的 clientId 当成 Host。 */
  attachConnection(): void {
    const previous = this.connection;
    previous.abort(new Error("Protocol interaction owner replaced"));
    if (this.connection === previous) this.connection = new AbortController();
  }

  disconnectConnection(error: Error): void {
    this.connection.abort(error);
  }

  /** 在首个 await 前固定真实连接。Inbox 校验会重建信封，不能靠给 wire 塞私有字段传递代次。 */
  runWithInteractionOwner<T>(command: unknown, run: () => T): T {
    const signal = this.connection.signal;
    if (
      typeof command !== "object" || command === null || !("type" in command) ||
      (command.type !== "resolveInteraction" && command.type !== "snoozeInteractionAutoResolution") ||
      !("payload" in command) || typeof command.payload !== "object" || command.payload === null ||
      !("interactionId" in command.payload) || typeof command.payload.interactionId !== "string"
    ) {
      return this.ingress.run({ signal }, run);
    }
    // 只捕获可答时的代号，不能让等待中的命令保活旧 listener，或在恢复完成后借用应答权。
    const interactionId = command.payload.interactionId;
    const entry = this.pending.get(interactionId);
    const settled = this.settled.get(interactionId);
    const generation = entry?.phase === "ready" ? entry.generation : settled?.generation;
    const turnId = entry?.options?.turnId ?? settled?.turnId;
    // 模式切换 handler 只传 mode，显式取消不能在这一步被丢掉后变成授权。
    const answer = "answer" in command.payload ? command.payload.answer : undefined;
    const refused = typeof answer === "object" && answer !== null && "action" in answer &&
      (answer.action === "cancel" || answer.action === "decline");
    return this.ingress.run({ signal, interactionId, generation, turnId, refused }, run);
  }

  commandBinding(interactionId: string): { turnId?: string; rejection?: V4InteractionRejectionReason } {
    const scope = this.ingress.getStore();
    if (!scope) return {};
    if (scope.signal.aborted || scope.signal !== this.connection.signal) {
      return { rejection: "fault.command.interactionRejected.ownerMismatch" };
    }
    const current = this.pending.get(interactionId) ?? this.settled.get(interactionId);
    if (scope.interactionId !== interactionId || (current && current.generation !== scope.generation)) {
      return { rejection: "fault.command.interactionRejected.cancelled" };
    }
    return { turnId: scope.turnId };
  }

  /** scope 可来自较早启动的工具链。旧链即便在重挂后才发起审批，也只能看到已撤销的信号。 */
  bindOwnerSignal(signal?: AbortSignal): AbortSignal {
    const owner = this.ingress.getStore()?.signal ?? this.connection.signal;
    return signal && signal !== owner ? AbortSignal.any([owner, signal]) : owner;
  }

  constructor(options: V4InteractionRegistryOptions = {}) {
    this.hiddenGraceMs = options.hiddenGraceMs ?? ASK_USER_QUESTION_HIDDEN_GRACE_MS;
    this.autoResolutionMs = options.autoResolutionMs ?? ASK_USER_QUESTION_AUTO_RESOLUTION_MS;
    this.now = options.now ?? Date.now;
  }

  /** 返回值不带参数时只注销；带 RPC 结果时由原登记原子裁决是否允许投递。 */
  register(
    interactionId: string,
    resolve: (answer: V4InteractionAnswer) => void,
    options?: V4InteractionRegistrationOptions,
    onRevoked?: RegisteredInteraction["onRevoked"],
  ): ((legacy?: LegacyCompletion) => void) & { ready?: Promise<void>; isLatest: () => boolean } {
    const signal = this.bindOwnerSignal(options?.signal);
    const previous = this.pending.get(interactionId);
    // 已断线的旧请求可能晚于重连登记抵达；不能先替换当前代再发现它已被撤销。
    const remaining = options?.expiresAt === undefined ? undefined : options.expiresAt - this.now();
    const cancelled = signal.aborted || options?.isCurrent?.() === false;
    if (cancelled || (remaining !== undefined && remaining <= 0)) {
      const reason = cancelled ? "cancelled" : "expired";
      if (!previous && !this.settled.has(interactionId)) {
        this.recordSettled(interactionId, options, reason);
      }
      onRevoked?.(reason);
      return Object.assign(() => undefined, { isLatest: () => false });
    }

    // 只允许同一问题重报沿用倒计时。裸 ID 复用时旧问题的 deadline 不能替新审批作答。
    const reannounced = previous && !previous.signal.aborted &&
      previous.options?.sessionId === options?.sessionId &&
      previous.options?.turnId === options?.turnId &&
      previous.options?.toolCallId === options?.toolCallId &&
      previous.options?.kind === options?.kind &&
      ownerOf(previous.options) === ownerOf(options)
      ? previous
      : undefined;
    // 先替换登记再通知旧 broker；abort 监听器可同步重入，不能让它看到仍能应答的旧代。
    if (previous) this.release(previous, "cancelled");
    this.settled.delete(interactionId);
    const entry: RegisteredInteraction = {
      generation: Symbol(),
      signal,
      phase: "replacing",
      resolve,
      options,
      onRevoked,
      autoResolutionEligible:
        reannounced?.autoResolutionEligible ??
        (options?.kind === "askUserQuestion" && this.askUserQuestionAutoResolutionEnabled),
      ...(options?.kind === "askUserQuestion"
        ? { autoResolution: reannounced?.autoResolution ?? options.initialAutoResolution }
        : {}),
    };
    if (previous && !reannounced) {
      this.removeFromSessionQueue(interactionId, previous.options?.sessionId, false);
    }
    this.pending.set(interactionId, entry);
    if (options && !reannounced) {
      const queue = this.queuesBySession.get(options.sessionId) ?? [];
      queue.push(interactionId);
      this.queuesBySession.set(options.sessionId, queue);
    }
    entry.abortListener = () => this.remove(interactionId, entry, "cancelled");
    signal.addEventListener("abort", entry.abortListener, { once: true });
    if (remaining !== undefined) {
      entry.expirationTimer = setTimeout(() => this.remove(interactionId, entry, "expired"), remaining);
    }
    previous?.onRevoked?.("cancelled");
    if (previous?.options && !reannounced) this.activateHead(previous.options.sessionId);

    // 旧 RPC 的 abort 可同步重入；问题读取还可能乱序返回。先占位，完成后只开放本代。
    const activate = (restored?: V4InteractionAutoResolution) => {
      if (this.invalidateIfNeeded(interactionId, entry)) return;
      entry.phase = "ready";
      entry.autoResolution ??= restored;
      if (entry.autoResolution && !entry.autoResolutionEligible) void this.convertToSnoozed(entry);
      if (options && this.queuesBySession.get(options.sessionId)?.[0] === interactionId) {
        this.activateHead(options.sessionId);
      }
    };
    let ready: Promise<void> | undefined;
    if (options?.kind === "askUserQuestion" && options.restoreAutoResolution && !entry.autoResolution &&
        !this.invalidateIfNeeded(interactionId, entry)) {
      entry.phase = "restoring";
      ready = this.withSessionWork(options.sessionId, options.restoreAutoResolution).then(activate);
    } else {
      activate();
    }

    const unregister = (legacy?: LegacyCompletion): void => {
      // 不能按裸 ID 注销或放行：重连后旧 RPC 也可能正常返回 allow。
      if (this.invalidateIfNeeded(interactionId, entry)) return;
      if (legacy && entry.fullAccessPending) {
        entry.afterGrantFailure = () => unregister(legacy);
        return;
      }
      if (legacy) delete entry.onRevoked;
      const status = legacy?.status ?? (entry.fullAccessPending ? "cancelled" : "resolved");
      this.remove(interactionId, entry, status);
      legacy?.deliver();
    };
    return Object.assign(unregister, {
      ready,
      isLatest: () => (this.pending.get(interactionId) ?? this.settled.get(interactionId))?.generation === entry.generation,
    });
  }

  /** v4 命令面必须带 session/client 身份；内部自动收口沿用当前登记的归属。 */
  resolveWithContext(
    interactionId: string,
    answer: V4InteractionAnswer,
    context: V4InteractionResolveContext = {},
  ): V4InteractionResolution {
    this.pruneSettled();
    const entry = this.pending.get(interactionId);
    if (!entry) return this.resolutionForSettled(interactionId, context);
    const rejection = this.validateContext(entry.options, context);
    if (rejection) return { status: "rejected", reasonCode: rejection };
    const invalid = this.invalidateIfNeeded(interactionId, entry);
    if (invalid) return invalid;
    if (entry.phase !== "ready") return rejectedLifecycle("cancelled");
    if (entry.fullAccessPending) {
      return {
        status: "rejected",
        reasonCode: "fault.command.interactionRejected.fullAccessPending",
      };
    }
    // 先删再 resolve：resolve 可能同步触发 broker finally 的注销，避免重入下重复投递。
    this.remove(interactionId, entry, "resolved");
    entry.resolve(answer);
    return { status: "resolved" };
  }

  /**
   * v4 resolveInteraction 命令收口：投递应答给等待中的反向请求（interaction-broker 的 race deferred）。
   * 返回是否命中——未命中（已被应答/已注销/未知 id）时命令面按幂等成功收口
   * （proto.alreadyResolved 语义，多端先到先得，晚到应答无害）。
   */
  resolve(
    interactionId: string,
    answer: V4InteractionAnswer,
    expectedSessionId?: string | null | V4InteractionResolveContext,
    pluginDiscoveryUi = false,
    expectedTurnId?: string | null,
    expectedOwnerClientId?: string | null,
  ): boolean {
    const context =
      expectedSessionId !== null && typeof expectedSessionId === "object"
        ? { ...expectedSessionId, ...(pluginDiscoveryUi ? { pluginDiscoveryUi: true } : {}) }
        : {
            sessionId: expectedSessionId,
            pluginDiscoveryUi,
            ...(expectedTurnId === undefined ? {} : { turnId: expectedTurnId }),
            ...(expectedOwnerClientId === undefined ? {} : { clientId: expectedOwnerClientId }),
          };
    return this.resolveWithContext(interactionId, answer, context).status === "resolved";
  }

  /** 带权限副作用的应答只对已登记的同 session 能力开放；失败保留请求供重试。 */
  async resolvePermissionModeWithContext(
    interactionId: string,
    context: V4InteractionResolveContext,
    mode: "guarded" | "yolo",
  ): Promise<V4InteractionResolution> {
    this.pruneSettled();
    const entry = this.pending.get(interactionId);
    if (!entry) return this.resolutionForSettled(interactionId, context);
    const rejection = this.validateContext(entry.options, context);
    if (rejection) return { status: "rejected", reasonCode: rejection };
    if (context.sessionId == null) {
      return { status: "rejected", reasonCode: "fault.command.interactionRejected.sessionMismatch" };
    }
    const invalid = this.invalidateIfNeeded(interactionId, entry);
    if (invalid) return invalid;
    const scope = this.ingress.getStore();
    if (entry.phase !== "ready" || (scope?.interactionId === interactionId && scope.refused)) {
      return rejectedLifecycle("cancelled");
    }
    if (entry.fullAccessPending) {
      const result = await entry.fullAccessPending.promise;
      // 并发请求共享失败或撤销，但不能复制首次授权的 resolvedBy 凭据。
      return result.status === "resolved" ? { status: "alreadyResolved" } : result;
    }
    // 先占位再同步进入 claimResponse，防止 broker 重入。命令可先被撤销，真实提交独立排空。
    const grant = Promise.withResolvers<V4InteractionResolution>();
    entry.fullAccessPending = grant;
    try {
      void this.withSessionWork(context.sessionId, () => this.commitPermissionMode(interactionId, entry, mode))
        .then(grant.resolve, grant.reject);
      return await grant.promise;
    } finally {
      delete entry.fullAccessPending;
      // 成功或撤销在 release 已丢弃暂存应答；只有失败才让 RPC 接着裁决。
      const resume = entry.afterGrantFailure;
      delete entry.afterGrantFailure;
      resume?.();
    }
  }

  private async commitPermissionMode(
    interactionId: string,
    entry: RegisteredInteraction,
    mode: "guarded" | "yolo",
  ): Promise<V4InteractionResolution> {
    if (!entry.options?.fullAccess) {
      throw new Error("Full access is not supported for this interaction");
    }
    try {
      await entry.options.fullAccess(mode);
    } catch (error) {
      // 旧实例失败不是新实例可重试的审批；只允许仍有效的原登记退回等待。
      const invalid = this.invalidateIfNeeded(interactionId, entry);
      if (invalid) return invalid;
      throw error;
    }
    const invalid = this.invalidateIfNeeded(interactionId, entry);
    if (invalid) return invalid;
    this.remove(interactionId, entry, "resolved");
    entry.resolve({ optionId: "allowOnce" });
    return { status: "resolved" };
  }

  /** 带权限副作用的旧 API；命令面使用上面的上下文版本。 */
  async resolvePermissionMode(
    interactionId: string,
    sessionId: string,
    mode: "guarded" | "yolo",
    expectedTurnId?: string | null,
    expectedOwnerClientId?: string | null,
  ): Promise<boolean> {
    const result = await this.resolvePermissionModeWithContext(
      interactionId,
      {
        sessionId,
        ...(expectedTurnId === undefined ? {} : { turnId: expectedTurnId }),
        ...(expectedOwnerClientId === undefined ? {} : { clientId: expectedOwnerClientId }),
      },
      mode,
    );
    if (result.status === "rejected") {
      // legacy broker 的布尔结果只表示是否投递；断线注销仍然是未投递。
      if (result.reasonCode === "fault.command.interactionRejected.cancelled") return false;
      if (result.reasonCode === "fault.command.interactionRejected.sessionMismatch") {
        throw new Error("Full access is not supported for this interaction");
      }
      throw new Error(result.reasonCode);
    }
    return result.status === "resolved";
  }

  /** 首次有效操作永久暂停当前 AskUserQuestion 的自动结束；重复/迟到调用为 noop。 */
  async snoozeAutoResolution(
    interactionId: string,
    expectedSessionId?: string | null,
    expectedTurnId?: string | null,
    expectedOwnerClientId?: string | null,
  ): Promise<boolean> {
    const entry = this.pending.get(interactionId);
    // ID 在进程内寻址，旁路控制和普通应答一样，不能仅凭 ID 操作另一会话的倒计时。
    if (
      entry?.options?.kind !== "askUserQuestion" ||
      this.validateContext(entry.options, {
        sessionId: expectedSessionId,
        turnId: expectedTurnId,
        clientId: expectedOwnerClientId,
      }) ||
      entry.phase !== "ready" || this.invalidateIfNeeded(interactionId, entry) ||
      !entry.autoResolution ||
      entry.autoResolution.state === "snoozed"
    ) {
      return false;
    }
    await this.convertToSnoozed(entry);
    return true;
  }

  /**
   * 取消并回收交互。工具/turn 终止方应调用这个入口，而不是只清 UI；它会清理
   * auto-resolution 与 expiry timer，并留下短暂 tombstone 拒绝迟到回复。
   */
  cancel(
    interactionId: string,
    expectedSessionId?: string | null,
    expectedTurnId?: string | null,
    expectedOwnerClientId?: string | null,
  ): boolean {
    const entry = this.pending.get(interactionId);
    // 旧 RPC 清理中同步重入的裸 ID 撤销不属于新代；新代自身的 abort 仍按引用生效。
    if (!entry || entry.phase === "replacing") return false;
    const rejection = this.validateBinding(entry.options, {
      sessionId: expectedSessionId,
      turnId: expectedTurnId,
      clientId: expectedOwnerClientId,
    });
    if (rejection) return false;
    this.remove(interactionId, entry, "cancelled");
    return true;
  }

  /**
   * 更新全局 gate。关闭会同步取消所有 timer，并在 ACK 前等待活动倒计时持久化为 snoozed；
   * 重新开启只允许之后新注册的问题计时。
   */
  async setAskUserQuestionAutoResolutionEnabled(enabled: boolean): Promise<number> {
    this.interactionPreferenceCommandApplied = true;
    return this.applyAskUserQuestionAutoResolutionEnabled(enabled);
  }

  /**
   * session 启动握手只负责旧 Host 兼容和首个 runtime 的初值。显式 workspace 命令一旦
   * 到达，迟到的启动握手不得覆盖更晚的设置提交。
   */
  async initializeAskUserQuestionAutoResolutionEnabled(enabled: boolean): Promise<number> {
    if (this.interactionPreferenceCommandApplied) return 0;
    return this.applyAskUserQuestionAutoResolutionEnabled(enabled);
  }

  private async applyAskUserQuestionAutoResolutionEnabled(enabled: boolean): Promise<number> {
    this.askUserQuestionAutoResolutionEnabled = enabled;
    if (enabled) return 0;

    const persistence: Promise<void>[] = [];
    let snoozedInteractionCount = 0;
    for (const entry of this.pending.values()) {
      if (entry.options?.kind !== "askUserQuestion") continue;
      entry.autoResolutionEligible = false;
      if (entry.autoResolution && entry.autoResolution.state !== "snoozed") {
        snoozedInteractionCount += 1;
        persistence.push(this.convertToSnoozed(entry));
      }
    }
    await Promise.all(persistence);
    return snoozedInteractionCount;
  }

  has(interactionId: string): boolean {
    return this.pending.get(interactionId)?.phase === "ready";
  }

  /** 应答权与资源占用分开：注销不能证明之前发出的授权或恢复读写已经结束。 */
  async withSessionWork<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    // 每次工作独立占位，旧代 finally 不得清掉同 ID 新代的在途事实。
    const work = { sessionId };
    this.draining.add(work);
    try {
      return await run();
    } finally {
      this.draining.delete(work);
    }
  }

  hasPendingForSession(sessionId: string): boolean {
    for (const work of this.draining) {
      if (work.sessionId === sessionId) return true;
    }
    for (const entry of this.pending.values()) {
      if (entry.options?.sessionId === sessionId) return true;
    }
    return false;
  }

  private activateHead(sessionId: string): void {
    const queue = this.queuesBySession.get(sessionId);
    const interactionId = queue?.[0];
    if (!interactionId) return;
    const entry = this.pending.get(interactionId);
    if (entry?.phase !== "ready" || entry.options?.kind !== "askUserQuestion" || !entry.autoResolutionEligible ||
        entry.signal.aborted || this.invalidateIfNeeded(interactionId, entry)) return;
    // 等待队首时恢复的绝对期限也要接续；不能给已排程的问题重复挂 timer。
    if (entry.autoResolution) {
      if (!entry.deadlineTimer) this.resumeAutoResolution(interactionId, entry);
      return;
    }
    const startedAt = this.now();
    const visibleAt = startedAt + this.hiddenGraceMs;
    const deadlineAt = startedAt + this.autoResolutionMs;
    entry.autoResolution = {
      state: "hiddenGrace",
      startedAt,
      visibleAt,
      deadlineAt,
    };
    this.notifyAutoResolution(entry);
    this.scheduleActiveAutoResolution(interactionId, entry);
  }

  private resumeAutoResolution(interactionId: string, entry: RegisteredInteraction): void {
    const sessionId = entry.options?.sessionId;
    if (!sessionId || this.queuesBySession.get(sessionId)?.[0] !== interactionId) {
      return;
    }
    const autoResolution = entry.autoResolution;
    if (!autoResolution) return;
    if (autoResolution.state === "snoozed") {
      this.notifyAutoResolution(entry);
      return;
    }
    const now = this.now();
    if (now >= autoResolution.deadlineAt) {
      queueMicrotask(() => this.resolveDeadline(interactionId, entry));
      return;
    }
    if (autoResolution.state === "hiddenGrace" && now >= autoResolution.visibleAt) {
      entry.autoResolution = {
        ...autoResolution,
        state: "visibleCountdown",
      };
    }
    this.notifyAutoResolution(entry);
    this.scheduleActiveAutoResolution(interactionId, entry);
  }

  private scheduleActiveAutoResolution(interactionId: string, entry: RegisteredInteraction): void {
    const autoResolution = entry.autoResolution;
    if (this.pending.get(interactionId) !== entry || !autoResolution || autoResolution.state === "snoozed") return;
    const now = this.now();
    if (autoResolution.state === "hiddenGrace") {
      entry.visibleTimer = setTimeout(
        () => {
          const current = this.pending.get(interactionId);
          if (current !== entry || current.autoResolution?.state !== "hiddenGrace") {
            return;
          }
          current.autoResolution = {
            state: "visibleCountdown",
            startedAt: autoResolution.startedAt,
            visibleAt: autoResolution.visibleAt,
            deadlineAt: autoResolution.deadlineAt,
          };
          this.notifyAutoResolution(current);
        },
        Math.max(0, autoResolution.visibleAt - now),
      );
    }
    entry.deadlineTimer = setTimeout(
      () => this.resolveDeadline(interactionId, entry),
      Math.max(0, autoResolution.deadlineAt - now),
    );
  }

  private resolveDeadline(interactionId: string, entry: RegisteredInteraction): void {
    // clearTimeout 无法撤销恢复时已经排入的微任务；旧回调也不得消费同 ID 的新登记。
    if (this.pending.get(interactionId) !== entry || entry.autoResolution?.state === "snoozed") return;
    this.resolveWithContext(interactionId, { action: "accept", content: { answers: {} } }, {
      sessionId: entry.options?.sessionId,
      turnId: entry.options?.turnId,
      clientId: ownerOf(entry.options),
    });
  }

  private validateBinding(
    options: V4InteractionRegistrationOptions | SettledInteraction | undefined,
    context: V4InteractionResolveContext,
  ): V4InteractionRejectionReason | undefined {
    // 命令面带 sessionId 时，legacy 无 options 的裸登记不能冒充一个有归属的审批。
    if (context.sessionId !== undefined && options?.sessionId !== context.sessionId) {
      return "fault.command.interactionRejected.sessionMismatch";
    }
    const owner = options && "settledAt" in options ? options.ownerClientId : ownerOf(options);
    if (owner !== undefined && owner !== context.clientId) {
      return "fault.command.interactionRejected.ownerMismatch";
    }
    if ((options?.turnId ?? null) !== (context.turnId ?? null)) {
      return "fault.command.interactionRejected.turnMismatch";
    }
    return undefined;
  }

  private validateContext(
    options: V4InteractionRegistrationOptions | SettledInteraction | undefined,
    context: V4InteractionResolveContext,
  ): V4InteractionRejectionReason | undefined {
    const rejection = this.validateBinding(options, context);
    if (rejection) return rejection;
    if (
      options?.kind === "pluginInstall" &&
      (!context.pluginDiscoveryUi || options.sessionId !== context.sessionId)
    ) {
      return "fault.command.interactionRejected.pluginDiscoveryUiRequired";
    }
    return undefined;
  }

  private resolutionForSettled(
    interactionId: string,
    context: V4InteractionResolveContext,
  ): V4InteractionResolution {
    const settled = this.settled.get(interactionId);
    if (!settled) return { status: "alreadyResolved" };
    const rejection = this.validateContext(settled, context);
    if (rejection) return { status: "rejected", reasonCode: rejection };
    return settled.status === "resolved" ? { status: "alreadyResolved" } : rejectedLifecycle(settled.status);
  }

  private recordSettled(
    interactionId: string,
    options: V4InteractionRegistrationOptions | undefined,
    status: SettledInteraction["status"],
    generation = Symbol(),
  ): void {
    this.settled.set(interactionId, {
      generation,
      status,
      sessionId: options?.sessionId,
      turnId: options?.turnId,
      ownerClientId: ownerOf(options),
      kind: options?.kind,
      settledAt: this.now(),
    });
    this.pruneSettled();
  }

  private pruneSettled(): void {
    const cutoff = this.now() - SETTLED_INTERACTION_RETENTION_MS;
    for (const [interactionId, entry] of this.settled) {
      if (entry.settledAt < cutoff) this.settled.delete(interactionId);
    }
    while (this.settled.size > MAX_SETTLED_INTERACTIONS) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
  }

  private invalidateIfNeeded(interactionId: string, entry: RegisteredInteraction): V4InteractionResolution | undefined {
    if (this.pending.get(interactionId) !== entry) return rejectedLifecycle("cancelled");
    // 更早挂载的 abort 回调可能同步应答；监听器尚未轮到本表不代表信号仍有效。
    const cancelled = entry.signal.aborted || entry.options?.signal?.aborted || entry.options?.isCurrent?.() === false;
    if (!cancelled && (entry.options?.expiresAt === undefined || entry.options.expiresAt > this.now())) return;
    const reason = cancelled ? "cancelled" : "expired";
    this.remove(interactionId, entry, reason);
    return rejectedLifecycle(reason);
  }

  private notifyAutoResolution(entry: RegisteredInteraction): void {
    if (!entry.autoResolution) return;
    void entry.options?.onAutoResolutionUpdated?.(entry.autoResolution);
  }

  private async convertToSnoozed(entry: RegisteredInteraction): Promise<void> {
    const autoResolution = entry.autoResolution;
    if (!autoResolution || autoResolution.state === "snoozed") return;
    // 暂停的是自动应答，不是交互本身的有效期；否则过期问题会一直占住队首。
    this.clearAutoResolutionTimers(entry);
    entry.autoResolution = {
      state: "snoozed",
      startedAt: autoResolution.startedAt,
      snoozedAt: this.now(),
    };
    await entry.options?.onAutoResolutionUpdated?.(entry.autoResolution);
  }

  private clearAutoResolutionTimers(entry: RegisteredInteraction): void {
    if (entry.visibleTimer) clearTimeout(entry.visibleTimer);
    if (entry.deadlineTimer) clearTimeout(entry.deadlineTimer);
    delete entry.visibleTimer;
    delete entry.deadlineTimer;
  }

  private release(entry: RegisteredInteraction, status: SettledInteraction["status"]): void {
    this.clearAutoResolutionTimers(entry);
    if (entry.expirationTimer) clearTimeout(entry.expirationTimer);
    if (entry.abortListener) entry.signal.removeEventListener("abort", entry.abortListener);
    delete entry.afterGrantFailure;
    if (status !== "resolved") entry.fullAccessPending?.resolve(rejectedLifecycle(status));
  }

  private remove(
    interactionId: string,
    entry: RegisteredInteraction,
    settlement: SettledInteraction["status"],
  ): void {
    if (this.pending.get(interactionId) !== entry) return;
    this.pending.delete(interactionId);
    this.release(entry, settlement);
    this.recordSettled(interactionId, entry.options, settlement, entry.generation);
    this.removeFromSessionQueue(interactionId, entry.options?.sessionId);
    if (settlement !== "resolved") entry.onRevoked?.(settlement);
  }

  private removeFromSessionQueue(interactionId: string, sessionId?: string, activate = true): void {
    if (!sessionId) return;
    const queue = this.queuesBySession.get(sessionId);
    if (!queue) return;
    const index = queue.indexOf(interactionId);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) {
      this.queuesBySession.delete(sessionId);
      return;
    }
    if (activate && index === 0) this.activateHead(sessionId);
  }
}
