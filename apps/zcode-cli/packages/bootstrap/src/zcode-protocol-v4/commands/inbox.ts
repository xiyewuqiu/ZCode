// Command inbox：统一命令 admission 与查询入口。
// 三类事实严格分离：in-flight / live input 永远 pinned；只有 settled 进入 512/session LRU。
import { createHash } from "node:crypto";
import type { ZCodeProtocolMethod } from "@zcode/shared";
import type { SessionExecutionTarget } from "../../session-execution/index.js";
import type {
  CommandAck,
  CommandEnvelope,
  CommandKey,
  CommandPayloadMap,
  ConversationInputIntent,
} from "@zcode/shared/zcode-protocol-v4";
import {
  COMMAND_QUERY_UNAVAILABLE_REASON,
  COMMANDS_REQUIRING_BASE_REVISION,
  PROTOCOL_V4_LIMITS,
  ROW_TARGETING_COMMANDS,
  commandAckSchema,
  opaqueProtocolIdSchema,
  parseCommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";

/** guard 裁决结果：拒绝（撤 optimistic）或 noop（晚到者静默收口，§6.3）。 */
export type GuardDecision =
  | { verdict: "allow" }
  | { verdict: "stale"; reasonCode: string; message?: string }
  | { verdict: "reject"; reasonCode: string; message?: string }
  | { verdict: "noop"; reasonCode: string; result?: CommandAck["result"] };

/** 内部查重元数据不属于 wire ACK，只有 inbox 消费。 */
export type PersistentCommandAck = CommandAck & { requestIdentity?: string };
type PersistentLookup = (key: CommandKey) => Promise<PersistentCommandAck | null> | PersistentCommandAck | null;

// 修复原因（2026-12-29）：旧 RPC 暂停与 V4 停止必须竞争同一前台控制位，不能分开拼键。
function foregroundGateKey(bucket: string, executionId: string | undefined): string {
  return JSON.stringify([bucket, "stop", executionId]);
}

// 控制不能等持锁的输入。同一交互、后台工作或前台执行则必须共用目标 gate，
// 否则慢查账会让旧停止越过恢复，或让同一审核的撤销和提交倒序。
function admissionKey(envelope: CommandEnvelope, bucket: string): string {
  const { type, payload } = envelope;
  switch (type) {
    case "stop":
      // 只用原意图排位。捕获钩子可重入，先调用它会让同一执行的后到命令抢跑。
      return foregroundGateKey(bucket, (payload as CommandPayloadMap["stop"]).expectedForegroundExecutionId);
    case "stopSubagent":
      return JSON.stringify([bucket, "background", (payload as CommandPayloadMap["stopSubagent"]).taskId]);
    case "resumeWorkflowRun":
    case "amendWorkflowRunSettings":
    case "cancelBackgroundWork":
      return JSON.stringify([bucket, "background", (payload as CommandPayloadMap[typeof type]).workId]);
    case "revokeWorkspaceHookTrust":
    case "resolveInteraction":
    case "snoozeInteractionAutoResolution":
    case "respondWorkspaceHookReview":
    case "toggleWorkspaceHookReviewItem": {
      const review = payload as CommandPayloadMap[typeof type];
      // 非 flow 的信任撤销没有交互目标，仍是普通会话写。
      return "interactionId" in review ? JSON.stringify([bucket, "interaction", review.interactionId]) : bucket;
    }
    default:
      return bucket;
  }
}

/** 入站和 Inbox 共用；原始信封可能尚未通过 schema，不能因探测目标而抛错。 */
export function mayInterruptForeground({ type, payload }: { type?: unknown; payload?: unknown }): boolean {
  // 该判据也用于驻留屏障前的原始收包。空目标只按命令键查账，不应受当前轮换代影响。
  if (type === "stop") {
    const expected = (payload as { expectedForegroundExecutionId?: unknown } | null | undefined)?.expectedForegroundExecutionId;
    return opaqueProtocolIdSchema.safeParse(expected).success;
  }
  return type === "pauseGoal" || type === "editUserQuery" || type === "retryTurn" ||
    type === "sendQueuedNow" ||
    (type === "sendText" && (payload as { requestedDelivery?: unknown } | null | undefined)?.requestedDelivery === "startNow");
}

// 只在已解析的本地信封上携带复核能力，既不进入 payload/摘要，也不随 ACK 或持久化传播。
type ExecutionCheck = Pick<SessionExecutionTarget, "isCurrent"> & Partial<Pick<SessionExecutionTarget, "foregroundExecutionId">>;
const executionTarget = Symbol("v4.executionTarget");
export function isCommandTargetCurrent(envelope: CommandEnvelope): boolean {
  const target = (envelope as CommandEnvelope & { [executionTarget]?: ExecutionCheck })[executionTarget];
  if (!target) return true;
  // LRU 已淘汰时再次到达的旧 Stop 会捕获新轮，单查 isCurrent 仍为真。不能把旧令牌改投新轮。
  if (envelope.type === "stop" && target.foregroundExecutionId !== undefined) {
    const expected = (envelope.payload as CommandPayloadMap["stop"]).expectedForegroundExecutionId;
    if (expected !== undefined && expected !== target.foregroundExecutionId) return false;
  }
  return target.isCurrent();
}

/** Host 编排、延后发出的 fork 到新 worktree：targetCwd 只有 Host 的 worktree 服务能设置。 */
function isHostDeferredFork(envelope: CommandEnvelope): boolean {
  return (
    envelope.type === "forkAssistant" &&
    (envelope.payload as { targetCwd?: unknown } | null)?.targetCwd !== undefined
  );
}

export interface CommandInboxHost {
  /** 先于查账 / 等待 FIFO 固定停止、抢占的原执行，宿主复用 session-execution。 */
  captureExecutionTarget?(sessionId: string): ExecutionCheck | undefined;
  /** 网关关闭也覆盖无预留 sessionId 的全局创建，与单条连接断开无关。 */
  isClosed?(): boolean;
  isSessionStopping?(sessionId: string): boolean;
  /** 幂等查询完成后、持有 session admission 时准备冷会话，不另设接受队列。 */
  prepareDecision?(envelope: CommandEnvelope): Promise<void>;

  /** 会话当前 revision；未知会话返回 null（createSession 用 null sessionId）。 */
  getRevision(sessionId: string): number | null;
  /** 会话当前投影代际；CAS 必须先校验 epoch，再校验 revision。 */
  getLogEpoch(sessionId: string): string | null;
  /** row-targeting command 的 entity/action 同源 resolver 裁决。 */
  validateRowTarget?(envelope: CommandEnvelope): GuardDecision;
  /** 业务 guard（product-protocol guard id）。缺省一律放行。 */
  guard?(envelope: CommandEnvelope): GuardDecision;
  /** 以下回调顺序就是持久化事实优先级；实现必须精确匹配 sourceCommandId。 */
  lookupTranscriptCommand?: PersistentLookup;
  lookupTimelineCommand?: PersistentLookup;
  lookupChildCommand?: PersistentLookup;
  lookupDiscardedCommand?: PersistentLookup;
  now?(): number;
}

interface CommandEntry {
  ack: CommandAck;
  requestIdentity?: string;
}

interface LegacyCommand {
  method: ZCodeProtocolMethod;
  params: Record<string, unknown> & { sessionId?: string; inputId?: string };
  pauseTarget?: ExecutionCheck;
}
type LegacyOutcome =
  | { kind: "executed"; result: unknown }
  | { kind: "error"; error: unknown }
  | { kind: "rejected"; reasonCode: "proto.commandConflict" | "fault.sessionLifecycle.stopping" | "guard.stopTargetChanged" };
type LegacyFlight = { legacy: true; requestIdentity: string; final: Promise<LegacyOutcome> };
type SettledEntry = CommandEntry | { legacy: LegacyOutcome; requestIdentity: string };

interface CommandRead {
  facts: Promise<PersistentCommandAck | null>;
  /** 先 query 后 handle：绑定本次读取期间的占位，不跨 reset 重新按 sessionId 寻址。 */
  final?: Promise<CommandAck>;
}

interface InFlightEntry {
  /** 首次 await 前已占位，但 guard 尚未给出 ACK。 */
  ack?: CommandAck;
  /** 队列已明确取消，但原 execute 还没返回；不提前放行下一条写。 */
  cancelled?: CommandAck;
  requestIdentity?: string;
  final: Promise<CommandAck>;
}

type CommandFinal = Pick<
  CommandAck,
  "status" | "reasonCode" | "message" | "result" | "memoryEnabled"
>;

interface LiveInputEntry extends CommandEntry {
  intent: ConversationInputIntent;
}

export type CommandInboxOutcome =
  | { kind: "ack"; ack: CommandAck }
  | {
      kind: "execute";
      envelope: CommandEnvelope;
      ack: CommandAck;
      /** CLI 串行 admission 分配的权威顺序；用它构造 ConversationInputIntent。 */
      admissionSeq: number;
      requestIdentity: string;
      admittedAt: number;
      queueItemId: string;
      /** 跨异步落账后仍按本次 admission 的真实目标复核封写，不从 wire key 猜会话。 */
      isStopping: () => boolean;
      /** 执行完成后回填终态并释放原 gate，返回与重试和查询共享的裁决。 */
      settle: (final: CommandFinal) => CommandAck;
    };

// createSession 与 null sessionId query 归全局桶。
const GLOBAL_BUCKET = "@global";
// Host 每次派发 createSession 时按当时的项目 roots 和灰度开关补入（zcodeAgentService
// buildConversationCommandEnvelope），不属于调用者请求。
const HOST_DERIVED_CREATE_SESSION_FIELDS = new Set([
  "additionalDirectories",
  "dynamicWorkflowEnabled",
  "dynamicWorkflowMode",
  "offPeakToolEnabled",
]);

// 首发与续发的 source.title 都是展示信息；只处理输入位置，不能误删审批 answer 或工作流参数。
function withoutSourceTitle(input: unknown): unknown {
  if (!input || typeof input !== "object" || !("source" in input)) return input;
  const { source } = input;
  if (!source || typeof source !== "object" || !("title" in source)) return input;
  const { title: _title, ...identity } = source;
  return { ...input, source: identity };
}

function requestIdentity(envelope: CommandEnvelope): string {
  // 连接重建不改变命令身份；不按前缀区分客户端，否则普通命令同键改正文也能拿到旧 ACK。
  // 同 requestId 改正文曾被当成合法重试，直接回放旧 ACK。摘要随原 owner 条目存活，
  // 不另建 ledger，也不保存凭据正文；issuedAt 和重读得到的 CAS 水位不是业务请求身份。
  let payload = envelope.payload;
  if (envelope.type === "createSession" && payload && typeof payload === "object") {
    // Bug 根因：项目 roots 在两次重试之间变化时，Host 补入的附加目录随之变化（E2E 实测 [] → [新 root]），
    // 同一创建请求被判成 proto.commandConflict。派发时补入的执行上下文不参与请求身份。
    const create = Object.fromEntries(
      Object.entries(payload).filter(([name]) => !HOST_DERIVED_CREATE_SESSION_FIELDS.has(name)),
    );
    payload = { ...create, firstInput: withoutSourceTitle(create.firstInput) };
  } else {
    payload = withoutSourceTitle(payload);
  }
  return hashRequest(envelope.clientId, envelope.type, payload);
}

function hashRequest(clientId: string, type: string, payload: unknown): string {
  if (payload && typeof payload === "object" && "modelExecution" in payload) {
    const execution = payload.modelExecution;
    if (execution && typeof execution === "object") {
      // 临时鉴权会轮换，但显式模型、权限与执行策略仍须属于同一业务请求。
      const { requestAuth: _requestAuth, ...policy } = execution as Record<string, unknown>;
      payload = { ...payload, modelExecution: policy };
    }
  }
  const content = JSON.stringify(
    [clientId, type, payload],
    (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
          )
        : value,
  );
  return createHash("sha256").update(content).digest("hex");
}

export function queueItemIdForCommand(commandId: string): string {
  return `queue_${commandId}`;
}

type GateRelease = () => void;

/**
 * FIFO async gate。返回显式 release 是因为 per-session gate 要跨过 gateway execute，
 * 直到 settle 才释放；普通 with-lock 会在 handle 返回时过早放行下一条 admission。
 */
class AsyncGateRegistry {
  private readonly tails = new Map<string, Promise<void>>();

  has(key?: string): boolean {
    return key === undefined ? this.tails.size > 0 : this.tails.has(key);
  }

  async acquire(key: string): Promise<GateRelease> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseCurrent();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
  }
}

export class CommandInbox {
  private readonly inFlight = new Map<string, Map<string | symbol, InFlightEntry | LegacyFlight>>();
  private readonly liveInputs = new Map<string, Map<string, LiveInputEntry>>();
  private readonly settled = new Map<string, Map<string, SettledEntry>>();
  private readonly admissionSeq = new Map<string, number>();
  private readonly reads = new Map<string, Map<string, CommandRead>>();
  private readonly releases = new Map<string, Promise<void>>();
  private readonly sessionGates = new AsyncGateRegistry();

  constructor(private readonly host: CommandInboxHost) {}

  async handle(raw: unknown): Promise<CommandInboxOutcome> {
    const parsed = parseCommandEnvelope(raw);
    if (!parsed.ok) {
      return this.ackOnly({
        commandId: this.extractCommandId(raw),
        status: "rejected",
        reasonCode: "proto.invalidPayload",
        message: parsed.error.message,
        revisionAtDecision: 0,
      });
    }
    const envelope = parsed.envelope;
    // 必须先确定合法桶再查重，否则带 sessionId 的创建可以绕开全局桶，反向也会泄漏创建回执。
    if ((envelope.type === "createSession") !== (envelope.sessionId === null)) {
      return this.ackOnly({
        commandId: envelope.commandId,
        status: "rejected",
        reasonCode: envelope.sessionId === null ? "proto.sessionNotFound" : "proto.invalidPayload",
        revisionAtDecision: 0,
      });
    }
    const identity = requestIdentity(envelope);
    const key = { sessionId: envelope.sessionId, commandId: envelope.commandId };
    const bucketKey = this.bucketKey(envelope.sessionId);
    const existing = this.memoryEntry(key);
    if (existing) {
      if (existing.requestIdentity && existing.requestIdentity !== identity)
        return this.ackOnly(this.requestConflict(key, existing.ack));
      const ack = "final" in existing ? await existing.final : existing.ack;
      // 冷回源的原摘要可能与抢先占位的请求不同；跟随者同样不能拿到原副作用结果。
      if (existing.requestIdentity && existing.requestIdentity !== identity)
        return this.ackOnly(this.requestConflict(key, ack));
      return this.ackOnly(this.retryAck(ack));
    }
    // 创建回执按 null 全局键重放；Host 已预留 ID 时，配置和首发必须占该会话的普通写位。
    // 否则 record 已注册而首发尚未提交时，另一端的发送会先执行，两个输入还会拿到同一序号。
    const admissionSession = envelope.type === "createSession"
      ? (envelope.payload as CommandPayloadMap["createSession"]).sessionId ?? null
      : key.sessionId;
    const admissionBucket = this.bucketKey(admissionSession);
    const stopping = (): boolean => this.stopping(admissionSession);
    // 本地封写不调用宿主；旧代排空期间不能再向其 FIFO 加入等待者。
    if (admissionSession !== null && this.releases.has(admissionSession)) return this.ackOnly(this.stoppingAck(key));

    // 第一次 await 之前按键占位并领取会话排位。旧实现先查账再排位，慢读会被后发输入超车；
    // 重试若持有互斥锁等待 final，又会把其后的异意图冲突一起挂住。
    const final = Promise.withResolvers<CommandAck>();
    const entry: InFlightEntry = { requestIdentity: identity, final: final.promise };
    const active = this.mapFor(this.inFlight, bucketKey);
    active.set(key.commandId, entry);
    const reading = this.reads.get(bucketKey)?.get(key.commandId);
    if (reading) reading.final = entry.final;
    let release: GateRelease | undefined;
    const finish = (ack: CommandAck, remember = false): CommandAck => {
      if (active.get(key.commandId) !== entry) return entry.ack!;
      entry.ack = ack;
      active.delete(key.commandId);
      if (active.size === 0) this.inFlight.delete(bucketKey);
      if (remember) {
        const live = this.liveInputs.get(bucketKey)?.get(key.commandId);
        if (live) live.ack = ack;
        else this.rememberSettled(bucketKey, key.commandId, { ack, requestIdentity: identity });
      }
      final.resolve(ack);
      release?.();
      return ack;
    };
    const stopAdmission = () => {
      const ack = this.stoppingAck(key);
      finish(ack);
      return this.ackOnly(ack);
    };
    try {
      const interrupt = mayInterruptForeground(envelope);
      const missingStopTarget = envelope.type === "stop" &&
        (envelope.payload as CommandPayloadMap["stop"]).expectedForegroundExecutionId === undefined;
      if (envelope.type === "stop" && !missingStopTarget && !interrupt) {
        return this.ackOnly(finish({ commandId: key.commandId, status: "rejected", reasonCode: "proto.invalidPayload", revisionAtDecision: 0 }));
      }
      const pending = [this.sessionGates.acquire(admissionKey(envelope, admissionBucket))];
      if (envelope.type === "resumeWorkflowRun" || envelope.type === "amendWorkflowRunSettings") {
        // 恢复和修订仍属普通写，同时与同 workId 的取消互斥。在同一同步段排位，不嵌套拿锁。
        pending.push(this.sessionGates.acquire(admissionBucket));
      }
      // 封写或捕获目标失败可以立即返回，但排位必须等前驱释放后再归还，否则后继会越过前驱。
      release = () => { for (const grant of pending) void grant.then((unlock) => unlock()); };
      if (stopping()) return stopAdmission();
      // 丢掉原令牌的重试与一条新的无目标停止不可区分；只能查账，不能借用当前轮。
      const target = interrupt && key.sessionId !== null
        ? this.host.captureExecutionTarget?.(key.sessionId) : undefined;
      if (target) Object.defineProperty(envelope, executionTarget, { value: target });
      const grants = await Promise.all(pending);
      release = () => { for (const unlock of grants) unlock(); };
      if (stopping()) return stopAdmission();
      // query 先到时，读取可能在等待 FIFO 期间已完成并移出 reads；必须消费绑定的原读，
      // 不能二次查账把已知的失败或未知副作用误判成未执行。
      const found = await (reading?.facts ?? this.readFacts(key));
      if (!found && !missingStopTarget && !stopping()) await this.host.prepareDecision?.(envelope);
      // 冷准备、等待 FIFO 和查账期间，事件流可能已补上原命令的 pin 或终态。
      // inFlight 只是查账占位，不能遮住这些事实，更不能以本次重试的正文替它补写摘要。
      const committed = this.recordedEntry(bucketKey, key.commandId);
      if (committed || found) {
        if (committed && found?.requestIdentity) committed.requestIdentity ??= found.requestIdentity;
        const { requestIdentity: original, ...ack } = committed
          ? { ...committed.ack, requestIdentity: committed.requestIdentity }
          : found!;
        entry.requestIdentity = original;
        finish(ack);
        return this.ackOnly(original && original !== identity ? this.requestConflict(key, ack) : this.retryAck(ack));
      }
      if (stopping()) return stopAdmission();
      const decision = this.decide(envelope);
      // 修复原因（2026-12-28）：空结果 ACK 也须证明原始目标。只绑定新裁决，绝不拿重投信封给回源事实补身份。
      if (envelope.clientId.startsWith("external:") && !missingStopTarget) {
        const { clientId, sessionId, type, payload } = envelope;
        decision.ack.externalBinding = {
          clientId, sessionId, type,
          ...(type === "stop" ? { expectedForegroundExecutionId: (payload as CommandPayloadMap["stop"]).expectedForegroundExecutionId } : {}),
          ...(type === "resolveInteraction" ? { interactionId: (payload as CommandPayloadMap["resolveInteraction"]).interactionId } : {}),
        };
      }
      if (decision.kind === "ack") {
        // 缺目标的旧重试不能用一次新 noop 覆盖已淘汰、结果仍不明的原键。
        finish(decision.ack, !missingStopTarget);
        return this.ackOnly(decision.ack);
      }
      const admissionSeq = (this.admissionSeq.get(admissionBucket) ?? 0) + 1;
      const admittedAt = this.host.now?.() ?? Date.now();
      this.admissionSeq.set(admissionBucket, admissionSeq);
      entry.ack = decision.ack;
      return {
        kind: "execute",
        envelope,
        ack: decision.ack,
        admissionSeq,
        requestIdentity: identity,
        admittedAt,
        queueItemId: queueItemIdForCommand(envelope.commandId),
        isStopping: stopping,
        settle: (result) => finish(entry.cancelled ?? { ...decision.ack, ...result }, true),
      };
    } catch (error) {
      // 封写探测本身也可能抛错。异常路径不能再次调用它，漏掉 final 和排位释放。
      const ack = admissionSession !== null && this.releases.has(admissionSession)
        ? this.stoppingAck(key) : this.queryUnavailableAck(key, error);
      finish(ack);
      return this.ackOnly(ack);
    }
  }

  // 修复原因（2026-12-27）：旧 RPC 直接写 runtime 会越过 V4 查账及队首提升。
  // 共用原 gate、在途表和终态 LRU，只保留原 RPC 结果，不伪造 V4 ACK 或持久输入。
  async handleLegacyCommand(
    { method, params, pauseTarget }: LegacyCommand,
    execute: () => Promise<unknown>,
  ): Promise<LegacyOutcome> {
    const sessionId = params.sessionId ?? null;
    const bucket = this.bucketKey(sessionId);
    // wire commandId 禁止 NUL；无稳定输入号仅用本地 Symbol 参与排空，绝不按 RPC id 去重。
    const key = params.inputId ? `\0legacy:${params.inputId}` : Symbol();
    const { expectedRevision: _revision, expectedProviderRevision: _provider, ...payload } = params;
    const identity = typeof key === "string" ? hashRequest("legacy", method, payload) : "";
    if (typeof key === "string") {
      const prior = this.inFlight.get(bucket)?.get(key) ?? this.settled.get(bucket)?.get(key);
      if (prior && "legacy" in prior) {
        if (prior.requestIdentity !== identity) return { kind: "rejected", reasonCode: "proto.commandConflict" };
        if ("final" in prior) return prior.final;
        this.touchSettled(bucket, key, prior);
        return prior.legacy;
      }
    }
    const stopping = { kind: "rejected", reasonCode: "fault.sessionLifecycle.stopping" } as const;
    if (sessionId !== null && this.releases.has(sessionId)) return stopping;
    const active = this.mapFor(this.inFlight, bucket);
    const final = Promise.withResolvers<LegacyOutcome>();
    active.set(key, { legacy: true, requestIdentity: identity, final: final.promise });
    const release = await this.sessionGates.acquire(pauseTarget
      ? foregroundGateKey(bucket, pauseTarget.foregroundExecutionId) : bucket);
    let outcome: LegacyOutcome;
    try {
      if (this.stopping(sessionId)) outcome = stopping;
      else if (pauseTarget && !pauseTarget.isCurrent()) outcome = { kind: "rejected", reasonCode: "guard.stopTargetChanged" };
      else outcome = { kind: "executed", result: await execute() };
    } catch (error) {
      outcome = { kind: "error", error };
    }
    try {
      if (typeof key === "string" && outcome.kind !== "rejected") {
        this.rememberSettled(bucket, key, { legacy: outcome, requestIdentity: identity });
      }
      return outcome;
    } finally {
      active.delete(key);
      if (!active.size) this.inFlight.delete(bucket);
      final.resolve(outcome);
      release();
    }
  }

  /** 已受理队首的内部提升复用同一 gate，不生成新的用户命令或建立第二份队列。 */
  async promoteQueuedInput(sessionId: string, promote: () => Promise<void>): Promise<void> {
    // 先占位再调用可同步重入的宿主，否则后到的普通写会越过队首提升。
    if (this.releases.has(sessionId)) return;
    const release = await this.sessionGates.acquire(this.bucketKey(sessionId));
    try {
      if (!this.stopping(sessionId)) await promote();
    } finally {
      release();
    }
  }

  /** 1..64 的上层 schema 由 gateway 校验；这里并行查询并保持 Promise.all 输入顺序。 */
  async query(
    keys: readonly CommandKey[],
  ): Promise<Array<{ key: CommandKey; result: CommandAck | "unknown" }>> {
    return Promise.all(keys.map((key) => this.queryOne(key)));
  }

  /** queue/guide admission 后 pin 同一个完整 intent；settled churn 不得触及它。 */
  pinLiveInput(sessionId: string, intent: ConversationInputIntent, ack?: CommandAck): void {
    const bucketKey = this.bucketKey(sessionId);
    const bucket = this.mapFor(this.liveInputs, bucketKey);
    const existingLive = bucket.get(intent.sourceCommandId);
    const flight = this.commandFlight(bucketKey, intent.sourceCommandId);
    // 未经 guard 的占位可能只是冲突重投；只有已准入命令才有权向 live 事实传递摘要。
    const previous = flight?.ack ? flight : existingLive ?? this.recordedEntry(bucketKey, intent.sourceCommandId);
    bucket.set(intent.sourceCommandId, {
      intent,
      requestIdentity: previous?.requestIdentity,
      ack: ack ??
        existingLive?.ack ??
        previous?.ack ?? {
          commandId: intent.sourceCommandId,
          status: "accepted",
          revisionAtDecision: 0,
        },
    });
    this.settled.get(bucketKey)?.delete(intent.sourceCommandId);
  }

  /** 仅消费原队列项的明确取消；移除投影、提升和断线本身都不是取消。 */
  cancelLiveInput(sessionId: string, item: Pick<ConversationInputIntent, "sourceCommandId" | "queueItemId">): void {
    const commandId = item.sourceCommandId;
    const live = this.liveInputs.get(this.bucketKey(sessionId))?.get(commandId);
    if (!live || live.intent.queueItemId !== item.queueItemId) return;
    this.releaseLiveInput({ sessionId, commandId }, {
      commandId,
      status: "failed",
      reasonCode: "fault.command.inputCancelled",
      revisionAtDecision: live.ack.revisionAtDecision,
    });
  }

  /** queue/guide 进入 transcript、取消或失败时解除 pin，并可把终态转入 settled LRU。 */
  releaseLiveInput(key: CommandKey, finalAck?: CommandAck): void {
    const bucketKey = this.bucketKey(key.sessionId);
    const inputs = this.liveInputs.get(bucketKey);
    const live = inputs?.get(key.commandId);
    const settled = this.settled.get(bucketKey)?.get(key.commandId);
    inputs?.delete(key.commandId);
    if (inputs?.size === 0) this.liveInputs.delete(bucketKey);
    const flight = this.commandFlight(bucketKey, key.commandId);
    if (live && flight?.ack && finalAck?.status === "failed") {
      // 取消可能由控制消息在 execute 返回前触发。沿用该次在途记录，避免迟到的 accepted 覆盖失败。
      flight.cancelled = finalAck;
      return;
    }
    if (finalAck ?? live?.ack) {
      this.rememberSettled(bucketKey, key.commandId, {
        ack: finalAck ?? live!.ack,
        requestIdentity: live?.requestIdentity ?? settled?.requestIdentity,
      });
    }
  }

  /** 无 record 的 createSession 与队首内部提升同样在此持有工作区准入。 */
  hasPendingWork(): boolean {
    return this.inFlight.size > 0 || this.liveInputs.size > 0 || this.sessionGates.has() ||
      this.reads.size > 0 || this.releases.size > 0;
  }

  hasPinnedSessionState(sessionId: string): boolean {
    const bucketKey = this.bucketKey(sessionId);
    return (
      this.sessionGates.has(bucketKey) || this.reads.has(bucketKey) ||
      (this.inFlight.get(bucketKey)?.size ?? 0) > 0 ||
      (this.liveInputs.get(bucketKey)?.size ?? 0) > 0
    );
  }

  /**
   * Resident 去激活后，inbox 也必须回到 CLI 冷启动状态。in-flight/live facts 不能清，
   * 调用方必须把它们作为回收保护条件；settled 仍可从 durable transcript/timeline 回源。
   */
  clearSession(sessionId: string): boolean {
    const bucketKey = this.bucketKey(sessionId);
    if (this.hasPinnedSessionState(sessionId)) return false;
    this.inFlight.delete(bucketKey);
    this.liveInputs.delete(bucketKey);
    this.settled.delete(bucketKey);
    this.admissionSeq.delete(bucketKey);
    return true;
  }

  /** 仅供已关闭执行准入并释放旧实例的换代路径；终态事实仍从持久账本回源。 */
  resetReleasedSession(sessionId: string): Promise<void> {
    const previous = this.releases.get(sessionId);
    if (previous) return previous;
    const bucketKey = this.bucketKey(sessionId);
    // 封写必须覆盖冷读取、等待 FIFO、独立控制命令和内部提升；只抓执行中的快照会漏掉前三者。
    const releasing = Promise.all([
      this.sessionGates.acquire(bucketKey),
      ...[...(this.inFlight.get(bucketKey)?.values() ?? [])].map((entry) => entry.final),
    ] as const).then(([release]) => {
      release();
      // 只读请求可以返回自己的旧快照，但新实例不能复用上一代的 pending lookup。
      this.reads.delete(bucketKey);
      this.liveInputs.delete(bucketKey);
      this.clearSession(sessionId);
    }).finally(() => this.releases.delete(sessionId));
    this.releases.set(sessionId, releasing);
    return releasing;
  }

  private stopping(sessionId: string | null): boolean {
    return this.host.isClosed?.() === true || (sessionId !== null &&
      (this.releases.has(sessionId) || this.host.isSessionStopping?.(sessionId) === true));
  }

  private stoppingAck(key: CommandKey): CommandAck {
    return { commandId: key.commandId, status: "rejected", reasonCode: "fault.sessionLifecycle.stopping", revisionAtDecision: 0 };
  }

  private async queryOne(
    key: CommandKey,
  ): Promise<{ key: CommandKey; result: CommandAck | "unknown" }> {
    const entry = this.memoryEntry(key);
    if (entry) return { key, result: "final" in entry ? await entry.final : entry.ack };
    const bucketKey = this.bucketKey(key.sessionId);
    const reads = this.mapFor(this.reads, bucketKey);
    let read = reads.get(key.commandId);
    if (!read) {
      // async 函数首个 await 前就会调用宿主。先登记再读，否则同步重入的查询或写入看不到原读。
      const facts = Promise.withResolvers<PersistentCommandAck | null>();
      read = { facts: facts.promise };
      reads.set(key.commandId, read);
      facts.resolve(this.readFacts(key));
    }
    try {
      const found = await read.facts;
      if (read.final) return { key, result: await read.final };
      // 读取期间到达的同代事实优先，且不能因为采用 live ACK 而丢掉已核实的原始摘要。
      if (this.reads.get(bucketKey) === reads) {
        const recorded = this.recordedEntry(bucketKey, key.commandId);
        if (recorded) {
          recorded.requestIdentity ??= found?.requestIdentity;
          read.final = Promise.resolve(recorded.ack);
          return { key, result: recorded.ack };
        }
      }
      if (!found) return { key, result: "unknown" };
      const { requestIdentity: _identity, ...ack } = found;
      return { key, result: ack };
    } catch (error) {
      return { key, result: read.final ? await read.final : this.queryUnavailableAck(key, error) };
    } finally {
      // 换代或下一次同键读已开始时，旧查询不能摘除新占位。
      if (reads.get(key.commandId) === read) reads.delete(key.commandId);
      if (!reads.size && this.reads.get(bucketKey) === reads) this.reads.delete(bucketKey);
    }
  }

  private commandFlight(bucket: string, id: string): InFlightEntry | undefined {
    const entry = this.inFlight.get(bucket)?.get(id);
    return entry && "legacy" in entry ? undefined : entry;
  }

  private memoryEntry(key: CommandKey): InFlightEntry | CommandEntry | undefined {
    const bucketKey = this.bucketKey(key.sessionId);
    return this.commandFlight(bucketKey, key.commandId) ?? this.recordedEntry(bucketKey, key.commandId);
  }

  private recordedEntry(bucketKey: string, commandId: string): CommandEntry | undefined {
    const pinned = this.liveInputs.get(bucketKey)?.get(commandId);
    if (pinned) return pinned;
    const settled = this.settled.get(bucketKey)?.get(commandId);
    if (!settled || "legacy" in settled) return undefined;
    this.touchSettled(bucketKey, commandId, settled);
    return settled;
  }

  private async readFacts(key: CommandKey): Promise<PersistentCommandAck | null> {
    for (const lookup of [
      this.host.lookupTranscriptCommand,
      this.host.lookupTimelineCommand,
      this.host.lookupChildCommand,
      this.host.lookupDiscardedCommand,
    ]) {
      const found = await lookup?.(key);
      if (!found) continue;
      const parsed = commandAckSchema.safeParse(found);
      const identity = found.requestIdentity;
      if (
        !parsed.success ||
        parsed.data.commandId !== key.commandId ||
        (identity !== undefined && (typeof identity !== "string" || !identity))
      ) {
        throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
      }
      return identity === undefined ? parsed.data : { ...parsed.data, requestIdentity: identity };
    }
    return null;
  }

  private decide(envelope: CommandEnvelope): { kind: "execute" | "ack"; ack: CommandAck } {
    const { commandId, sessionId, type } = envelope;
    const revision = sessionId === null ? 0 : this.host.getRevision(sessionId);
    const terminal = (decision: Exclude<GuardDecision, { verdict: "allow" }>) => ({
      kind: "ack" as const,
      ack: {
        commandId,
        status: decision.verdict === "reject" ? "rejected" as const : decision.verdict,
        reasonCode: decision.reasonCode,
        revisionAtDecision: revision ?? 0,
        ...(decision.verdict === "noop" ? { result: decision.result } : { message: decision.message }),
      },
    });
    if (revision === null) return terminal({ verdict: "reject", reasonCode: "proto.sessionNotFound" });

    // setHighspeedMetrics 只依赖行代际，不要求 revision。把 epoch 校验嵌在 revision CAS 里
    // 会允许旧投影的指标写到复用行号的新投影；所有行命令统一先校验 epoch（§6.4）。
    if (ROW_TARGETING_COMMANDS.has(type) && sessionId !== null && envelope.baseLogEpoch !== this.host.getLogEpoch(sessionId)) {
      return terminal({ verdict: "stale", reasonCode: "proto.staleLogEpoch" });
    }
    if (COMMANDS_REQUIRING_BASE_REVISION.has(type)) {
      if (envelope.baseRevision === undefined) {
        return terminal({ verdict: "reject", reasonCode: "proto.missingBaseRevision" });
      }
      // Host 延后到 worktree 建好才派发 fork，期间标题等投影可能推进 revision；仍校验 epoch、实体和动作。
      if (envelope.baseRevision !== revision && !isHostDeferredFork(envelope)) {
        return terminal({ verdict: "stale", reasonCode: "proto.staleRevision" });
      }
    }

    // 行目标 noop 也是终态；过去只识别 stale/reject，会继续穿透业务 guard 并执行副作用。
    const target = this.host.validateRowTarget?.(envelope);
    if (target && target.verdict !== "allow") return terminal(target);
    const decision = this.host.guard?.(envelope);
    if (decision && decision.verdict !== "allow") return terminal(decision);
    // 旧 V4 允许空载荷，但 LRU 淘汰后无法辨认原执行；禁止将此请求下发给任何执行器。
    if ((type === "stop" && (envelope.payload as CommandPayloadMap["stop"]).expectedForegroundExecutionId === undefined) ||
        !isCommandTargetCurrent(envelope)) {
      return terminal({ verdict: "noop", reasonCode: "guard.stopTargetChanged" });
    }
    return { kind: "execute", ack: { commandId, status: "accepted", revisionAtDecision: revision } };
  }

  private requestConflict(key: CommandKey, original?: CommandAck): CommandAck {
    return {
      commandId: key.commandId,
      status: "rejected",
      reasonCode: "proto.commandConflict",
      message: "Command ID was already used for a different request.",
      revisionAtDecision: original?.revisionAtDecision ?? 0,
    };
  }

  private retryAck(ack: CommandAck): CommandAck {
    // 仅成功或 noop 可包装为 duplicate；不得把失败、过期或封写拒绝升级成接受。
    return ack.status === "accepted" || ack.status === "noop" ? { ...ack, status: "duplicate" } : ack;
  }

  private queryUnavailableAck(key: CommandKey, _error: unknown): CommandAck {
    return {
      commandId: key.commandId,
      status: "failed",
      reasonCode: COMMAND_QUERY_UNAVAILABLE_REASON,
      // getRevision 本身也可能是失败源，异常路径不能二次读它而漏掉 gate 释放。
      revisionAtDecision: 0,
    };
  }

  private ackOnly(ack: CommandAck): CommandInboxOutcome {
    return { kind: "ack", ack };
  }

  private bucketKey(sessionId: string | null): string {
    return sessionId === null ? GLOBAL_BUCKET : `session:${sessionId}`;
  }

  private mapFor<K, T>(store: Map<string, Map<K, T>>, bucketKey: string): Map<K, T> {
    let bucket = store.get(bucketKey);
    if (!bucket) {
      bucket = new Map();
      store.set(bucketKey, bucket);
    }
    return bucket;
  }

  private touchSettled(bucketKey: string, commandId: string, entry: SettledEntry) {
    const bucket = this.mapFor(this.settled, bucketKey);
    bucket.delete(commandId);
    return bucket.set(commandId, entry);
  }

  private rememberSettled(bucketKey: string, commandId: string, entry: SettledEntry): void {
    const bucket = this.touchSettled(bucketKey, commandId, entry);
    while (bucket.size > PROTOCOL_V4_LIMITS.idempotencyTablePerSession) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
  }

  private extractCommandId(raw: unknown): string {
    if (typeof raw === "object" && raw !== null && "commandId" in raw) {
      const id = (raw as { commandId: unknown }).commandId;
      if (typeof id === "string") return id;
    }
    return "";
  }
}
