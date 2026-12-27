import { randomUUID } from "node:crypto";
import {
  EXTERNAL_API_CAPABILITIES as capability,
  EXTERNAL_API_ERROR_CODES,
  EXTERNAL_API_METHODS as method,
  EXTERNAL_API_MAX_PROTOCOL_VERSION,
  EXTERNAL_API_MIN_PROTOCOL_VERSION,
  EXTERNAL_API_SESSIONS_WRITE_MIN_VERSION,
  externalApiErrorMessageSchema,
  externalApiEventsReadResultSchema,
  externalApiHelloAckMessageSchema,
  externalApiHelloMessageSchema,
  externalApiInputSendParamsSchema,
  externalApiInputSendResultSchema,
  externalApiRequestMessageSchema,
  externalApiResponseMessageSchema,
  externalApiSessionsCreateParamsSchema,
  externalApiSessionsCreateResultSchema,
  externalApiSessionsListResultSchema,
  externalApiSessionsReadParamsSchema,
  externalApiSessionsReadResultSchema,
  externalApiWorkspaceTargetSchema,
  isAuxiliarySessionKind,
  isReadonlyAgentSessionKind,
  uuidv7,
  zcodeSessionKindSchema,
  type ExternalApiMethod,
  type ExternalApiSessionSummary,
  type ExternalApiSessionsReadResult,
  type ExternalApiWorkspaceTarget,
} from "@zcode/shared";
import type { TerminalServiceEnvironment } from "../env.js";

const DEFAULT_PORT = 3031;
const MAX_PORT = 65_535;
const REQUEST_TIMEOUT_MS = 30_000;
const CONNECTION_HEADER = "x-zcode-external-connection-id";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const KNOWN_ERRORS = new Set<string>(Object.values(EXTERNAL_API_ERROR_CODES));
const PAGE_SIZE = 100;
const EVENT_GAP = "Service event gap or conflicting identity; attach again to refresh the snapshot.";
const INVALID_RESPONSE = "Invalid or mismatched External API response.";
const sessionIdSchema = externalApiSessionsReadParamsSchema.shape.sessionId.refine(
  (id) => !/[\s\p{Cc}]/u.test(id),
);

// stable-external-api §4 的可选 v1 能力尚未收入 shared 常量；只复用公开 schema，
// 不跨包导入 server 实现。握手未启用的扩展绝不调用。
const RESUME = "sessions/resume";
const COMMAND_READ = "commands/read";
const RESUME_CAPABILITY = "sessions.resume";
const COMMAND_READ_CAPABILITY = "commands.read";
const counter = externalApiSessionsReadResultSchema.shape.projection.shape.turnCount;
const resumeSchema = externalApiSessionsReadResultSchema.extend({
  // 仅校验服务发来的不透明标识，不能从工作区或裸 seq 自行构造；旧版恢复扩展没有此字段。
  eventEpoch: externalApiHelloAckMessageSchema.shape.connectionId.regex(/^[a-f0-9]{64}$/u).optional(),
  eventSeq: counter.max(Number.MAX_SAFE_INTEGER),
  stateRevision: counter,
  activeTurnId: externalApiSessionsReadParamsSchema.shape.sessionId.optional(),
});
const lookupSchema = externalApiInputSendResultSchema.omit({ message: true }).extend({
  commandId: externalApiInputSendResultSchema.shape.inputId,
  sessionId: externalApiInputSendResultSchema.shape.sessionId.optional(),
  inputId: externalApiInputSendResultSchema.shape.inputId.optional(),
});

export type TerminalClient = Awaited<ReturnType<typeof connectTerminal>>;

/** 每次绑定独占；后续 sessions/read 没有代际字段，不能用刷新投影覆盖这组游标。 */
export interface TerminalEventCursor {
  readonly sessionId: string;
  readonly eventEpoch?: string;
  readonly watermark: number;
  afterSeq: number;
  readonly recent: Map<number, string>;
}

interface ConnectionOptions {
  service: TerminalServiceEnvironment;
  workspace: ExternalApiWorkspaceTarget;
  readOnly: boolean;
  canCreate: boolean;
  interactive: boolean;
  listOnly?: boolean;
  handshakeSignal?: AbortSignal;
  version: string;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}

/** 仅本地构造的安全诊断可以交给终端；不回显 transport、服务端消息或原始响应。 */
export class ServiceFailure extends Error {}
class RequestDenied extends ServiceFailure {}
class AdmissionDenied extends ServiceFailure {}

export function terminalError(error: unknown): string {
  return error instanceof ServiceFailure ? error.message : "Service disconnected; attach again to inspect the session.";
}

export function unknownOutcome(commandId: string): string {
  return `Service outcome unknown (${commandId}). Verify on the original service before sending again.`;
}

/** 不探测端口、不接受 URL：启动环境携带 bearer，不能跟随重定向将它交给另一来源。 */
function endpoint({ token, host, port }: TerminalServiceEnvironment) {
  const hostname = host?.trim().toLowerCase() ?? "127.0.0.1";
  const raw = port?.trim() ?? String(DEFAULT_PORT);
  if (!token?.trim()) throw new ServiceFailure("Service requires ZCODE_EXTERNAL_API_TOKEN.");
  if (!LOOPBACK_HOSTS.has(hostname) || !/^\d+$/u.test(raw) || Number(raw) < 1 || Number(raw) > MAX_PORT) {
    throw new ServiceFailure("External API requires a loopback host and a valid port.");
  }
  return {
    origin: `http://${hostname === "::1" ? "[::1]" : hostname}:${Number(raw)}`,
    authorization: `Bearer ${token.trim()}`,
  };
}

// HTTP 层先鉴权、检查连接与请求大小，再解析 RPC，因此这些前置拒绝可以没有请求 id。
// 其他错误必须关联当前请求；仅靠状态码或未关联的错误正文不能判定命令没有递交。
function rejectedBeforeDispatch(code: string, status: number, matched: boolean) {
  switch (code) {
    case EXTERNAL_API_ERROR_CODES.unauthorized: return status === 401;
    // HTTP 注册表查不到连接时尚无请求 ID；已派发的请求也可能在等待 ACK 时到期，
    // 此时 expire 会带回原请求 ID，不能误报为未提交，更不能由终端补投。
    case EXTERNAL_API_ERROR_CODES.connectionNotFound:
    case EXTERNAL_API_ERROR_CODES.connectionExpired: return !matched && status === 400;
    case EXTERNAL_API_ERROR_CODES.payloadTooLarge: return status === 413;
    case EXTERNAL_API_ERROR_CODES.workspaceForbidden:
    case EXTERNAL_API_ERROR_CODES.capabilityUnavailable: return matched && status === 403;
    case EXTERNAL_API_ERROR_CODES.methodNotFound: return matched && status === 404;
    case EXTERNAL_API_ERROR_CODES.invalidRequest: return matched && status === 400;
    default: return false;
  }
}

// 修复原因（2026-12-27）：External API 的种类是开放字符串，不能把未来的 Agent 类型当作用户任务。
// 老服务的 user 对应交互会话；现有种类仍按共享判断区分辅助对话和只读 child。
function knownSessionKind(kind: string): boolean {
  return kind === "user" || zcodeSessionKindSchema.safeParse(kind).success;
}

function observationOnly(session: ExternalApiSessionSummary): boolean {
  return !knownSessionKind(session.sessionKind) || isReadonlyAgentSessionKind(session.sessionKind);
}

export async function connectTerminal(options: ConnectionOptions) {
  const { signal, fetcher = fetch } = options;
  // 修复原因（2026-12-27）：schema 会复制并 trim identity；接受被改写的结果会把已读会话的下一条输入送往同名任务。
  // 握手前必须逐字校验 workspace path、identity 和逻辑端点，不能用存在性判断代替原值匹配。
  const target = externalApiWorkspaceTargetSchema.safeParse(options.workspace);
  if (!target.success || target.data.workspacePath !== options.workspace.workspacePath ||
      target.data.workspaceIdentity !== options.workspace.workspaceIdentity ||
      target.data.remoteSessionId !== options.workspace.remoteSessionId ||
      Boolean(target.data.workspaceIdentity) !== Boolean(target.data.remoteSessionId)) {
    throw new ServiceFailure("Invalid service workspace binding.");
  }
  const workspace = target.data;
  const { origin, authorization } = endpoint(options.service);
  const requested: string[] = [capability.sessionsRead];
  if (!options.listOnly) requested.push(RESUME_CAPABILITY);
  if (options.interactive) requested.push(capability.eventsRead);
  if (!options.readOnly && !options.listOnly) {
    requested.push(capability.inputWrite, COMMAND_READ_CAPABILITY);
    if (options.canCreate) requested.push(capability.sessionsWrite);
  }

  async function post(body: unknown, connectionId?: string, abort?: AbortSignal, requestId?: string | number) {
    // 超时只终止本次 HTTP 等待；它从不是执行失败、空闲、接管或重试的依据。
    const requestSignal = AbortSignal.any([
      signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(abort ? [abort] : []),
    ]);
    requestSignal.throwIfAborted();
    const response = await fetcher(`${origin}/v1/${connectionId ? "rpc" : "hello"}`, {
      method: "POST", redirect: "error", signal: requestSignal,
      headers: {
        authorization, "content-type": "application/json",
        ...(connectionId ? { [CONNECTION_HEADER]: connectionId } : {}),
      },
      body: JSON.stringify(body),
    });
    const data: unknown = await response.json();
    requestSignal.throwIfAborted();
    const failure = externalApiErrorMessageSchema.safeParse(data);
    if (failure.success) {
      const { id, error: { code } } = failure.data;
      if (id !== undefined && id !== requestId) throw new ServiceFailure(INVALID_RESPONSE);
      // Source 的写门在递交命令前拒绝。只有当前 RPC 的明确裁决才能免查账，不能凭 403 或文案猜测。
      if (id !== undefined && response.status === 403 && code === "fault.sessionResident.readonly") {
        writeDenied = true;
        throw new AdmissionDenied("Read-only service attachment; another connection holds write access.");
      }
      if (rejectedBeforeDispatch(code, response.status, id !== undefined)) {
        throw new RequestDenied(`External API: ${code}.`);
      }
      if (requestId !== undefined && id === undefined) throw new ServiceFailure(INVALID_RESPONSE);
      if (code === "event_gap") throw new ServiceFailure(EVENT_GAP);
      throw new ServiceFailure(`External API: ${KNOWN_ERRORS.has(code) ? code : "request failed"}.`);
    }
    if (!response.ok) throw new ServiceFailure(`External API HTTP ${response.status}.`);
    return data;
  }

  const hello = externalApiHelloMessageSchema.parse({
    type: "external-hello", protocolVersion: EXTERNAL_API_MAX_PROTOCOL_VERSION,
    minProtocolVersion: EXTERNAL_API_MIN_PROTOCOL_VERSION,
    clientId: `terminal-${randomUUID()}`, clientVersion: options.version, capabilities: requested,
  });
  const handshake = await post(hello, undefined, options.handshakeSignal).catch((error: unknown) => {
    throw new ServiceFailure(terminalError(error), { cause: error });
  });
  const parsed = externalApiHelloAckMessageSchema.safeParse(handshake);
  // /v1 是 HTTP 路由，不是协商版本。v1 可观察和向已绑定会话输入，但整组
  // sessions.write（包含需原执行 ID 的 stop）不可用，不能采信自相矛盾的授权。
  if (!parsed.success || parsed.data.protocolVersion < EXTERNAL_API_MIN_PROTOCOL_VERSION ||
      parsed.data.protocolVersion > hello.protocolVersion ||
      (parsed.data.protocolVersion < EXTERNAL_API_SESSIONS_WRITE_MIN_VERSION &&
        parsed.data.capabilities.includes(capability.sessionsWrite)) ||
      !parsed.data.connectionId.trim() || /[\s\p{Cc}]/u.test(parsed.data.connectionId) ||
      parsed.data.enabledCapabilities.some((name) => !requested.includes(name) ||
        !parsed.data.capabilities.includes(name) || parsed.data.unsupportedCapabilities.includes(name))) {
    throw new ServiceFailure("Incompatible External API handshake.");
  }
  const { connectionId, enabledCapabilities } = parsed.data;
  if (!enabledCapabilities.includes(capability.sessionsRead) ||
      (options.interactive && !enabledCapabilities.includes(capability.eventsRead))) {
    throw new ServiceFailure("External API did not grant session observation.");
  }
  const readOnly = options.readOnly || !enabledCapabilities.includes(capability.inputWrite);
  const canCreate = !readOnly && options.canCreate && enabledCapabilities.includes(capability.sessionsWrite);
  const canResume = enabledCapabilities.includes(RESUME_CAPABILITY);
  const canLookup = !readOnly && enabledCapabilities.includes(COMMAND_READ_CAPABILITY);
  let sealed: string | undefined;
  let pendingCommand: string | undefined;
  let unconfirmedCommand: string | undefined;
  let writeDenied = false;
  // 只认本连接最后一次绑定读出的摘要对象。相同 sessionId 的另一个观察者不共享写入资格。
  let bindingGeneration = 0;
  let boundSession: ExternalApiSessionSummary | undefined;
  function close() {
    signal.removeEventListener("abort", close);
    bindingGeneration++;
    boundSession = undefined;
    sealed ??= "Service attachment closed.";
  }
  signal.addEventListener("abort", close, { once: true });

  function seal(error: unknown) {
    sealed ??= terminalError(error);
    return new ServiceFailure(sealed, { cause: error });
  }

  async function rpc(name: ExternalApiMethod | typeof RESUME | typeof COMMAND_READ, params: unknown, abort?: AbortSignal) {
    if (sealed) throw new ServiceFailure(sealed);
    const request = externalApiRequestMessageSchema.parse({
      type: "external-request", method: name, id: randomUUID(), params,
    });
    const response = externalApiResponseMessageSchema.safeParse(await post(request, connectionId, abort, request.id));
    if (!response.success || response.data.id !== request.id) throw new ServiceFailure(INVALID_RESPONSE);
    return response.data.result;
  }

  async function observe<T>(read: () => Promise<T>, abort?: AbortSignal): Promise<T> {
    try {
      const value = await read();
      abort?.throwIfAborted();
      if (sealed) throw new ServiceFailure(sealed);
      return value;
    } catch (error) {
      // 换会话主动撤销的是旧读者，不能因此封锁新观察者。切换本身失败由绑定方封写。
      if (signal.aborted || abort?.aborted) throw new ServiceFailure("Observation cancelled; attach again.", { cause: error });
      throw seal(error);
    }
  }

  async function list(abort?: AbortSignal) {
    return observe(async () => {
      const raw = await rpc(method.sessionsList, { workspace, limit: PAGE_SIZE }, abort);
      const result = externalApiSessionsListResultSchema.parse(raw);
      // 列表也是 /continue 的写入目标来源。shared schema 会 trim，必须核对未经转换的身份。
      const original = (raw as typeof result).sessions;
      const ids = new Set<string>();
      for (const [index, item] of result.sessions.entries()) {
        if (original[index]?.sessionId !== item.sessionId || original[index]?.sessionKind !== item.sessionKind ||
            !sessionIdSchema.safeParse(item.sessionId).success || ids.has(item.sessionId)) {
          throw new ServiceFailure("Invalid service session ID or kind.");
        }
        ids.add(item.sessionId);
      }
      // fork / workflow_parent 的 parent 只记录来源；反过来，旧数据里缺 parent 的辅助会话也不是根。
      return result.sessions.filter((item) => knownSessionKind(item.sessionKind) && !isAuxiliarySessionKind(item.sessionKind) &&
        (!item.parentSessionId || item.sessionKind === "fork" || item.sessionKind === "workflow_parent"))
        .sort((left, right) => right.updatedAt - left.updatedAt);
    }, abort);
  }

  async function read(sessionId: string, abort?: AbortSignal, bind = false): Promise<
    ExternalApiSessionsReadResult & { eventEpoch?: string; eventSeq?: number }
  > {
    if (bind) {
      if (pendingCommand) throw new ServiceFailure("Awaiting an earlier service receipt.");
      bindingGeneration++;
      boundSession = undefined;
    }
    const generation = bindingGeneration;
    const previous = boundSession;
    const params = externalApiSessionsReadParamsSchema.safeParse({ workspace, sessionId });
    // 共享参数 schema 会 trim。必须在发起恢复前比对原串，等响应回来才拒绝已经读错了会话。
    if (!params.success || params.data.sessionId !== sessionId || !sessionIdSchema.safeParse(sessionId).success) {
      throw new ServiceFailure("Invalid service session ID.");
    }
    const snapshot = await observe(async () => {
      const raw = await rpc(bind && canResume ? RESUME : method.sessionsRead, params.data, abort);
      const result = bind && canResume ? resumeSchema.parse(raw) : externalApiSessionsReadResultSchema.parse(raw);
      // shared 的 trim 不能把错目标修成正确目标；刷新只接受原绑定，不从另一次读推导新的权限。
      const original = (raw as ExternalApiSessionsReadResult).session;
      if (result.session.sessionId !== sessionId || original.sessionId !== sessionId ||
          original.sessionKind !== result.session.sessionKind) {
        throw new ServiceFailure("Service session mismatch.");
      }
      return result;
    }, abort);
    if (generation !== bindingGeneration || previous !== boundSession || signal.aborted || abort?.aborted) {
      throw new ServiceFailure("Service session binding changed.");
    }
    if (bind || previous?.sessionId === sessionId) {
      if (!bind && previous && observationOnly(previous) && !observationOnly(snapshot.session)) {
        throw seal(new ServiceFailure("Session access changed; attach again before sending."));
      }
      boundSession = Object.freeze(snapshot.session);
    }
    return snapshot;
  }

  async function events(view: Readonly<TerminalEventCursor>, abort: AbortSignal) {
    const { sessionId, afterSeq, eventEpoch, recent, watermark } = view;
    if (!boundSession || boundSession.sessionId !== sessionId ||
        !sessionIdSchema.safeParse(sessionId).success) {
      throw new ServiceFailure("No matching service session binding.");
    }
    if (!enabledCapabilities.includes(capability.eventsRead) || (eventEpoch !== undefined && !canResume)) {
      throw new ServiceFailure("Service event observation is not enabled.");
    }
    return observe(async () => {
      const raw = await rpc(method.eventsRead, { workspace, sessionId, afterSeq, eventEpoch, limit: PAGE_SIZE }, abort);
      const page = externalApiEventsReadResultSchema.parse(raw);
      const original = (raw as typeof page).events;
      if (page.events.length > PAGE_SIZE || page.events.some((event, index) =>
        original[index]?.sessionId !== sessionId || original[index]?.eventId !== event.eventId ||
        event.sessionId !== sessionId || !Number.isSafeInteger(event.seq))) {
        throw new ServiceFailure("Invalid service event binding.");
      }
      // 先校验整页再交给观察者推进游标。旧端日志允许跳号，提供代际标识的服务负责补齐前序；
      // 不能把冲突事件、尾页或空页误判为已经追平，也不能从这些事件重建并投递用户输入。
      const ids = new Map(recent);
      const sequences = new Map(Array.from(recent, ([seq, id]) => [id, seq] as const));
      const fresh: typeof page.events = [];
      let cursor = afterSeq;
      for (const event of page.events.sort((left, right) => left.seq - right.seq)) {
        const { seq, eventId } = event;
        if ((ids.has(seq) && ids.get(seq) !== eventId) ||
            (sequences.has(eventId) && sequences.get(eventId) !== seq)) throw new ServiceFailure(EVENT_GAP);
        ids.set(seq, eventId);
        sequences.set(eventId, seq);
        if (seq <= cursor) continue;
        if (eventEpoch !== undefined && seq !== cursor + 1) throw new ServiceFailure(EVENT_GAP);
        fresh.push(event);
        cursor = seq;
      }
      if (cursor < watermark && !fresh.length) throw new ServiceFailure(EVENT_GAP);
      return { events: fresh, full: page.events.length === PAGE_SIZE };
    }, abort);
  }

  // 终端创建一定携带 firstInput，只有 sessionId 不能证明首输入被接纳。
  // shared 的字符串 schema 会 trim，故直接回执与查证都要比对响应原串，不能把错键归一成原键。
  function matchesInputReceipt(result: unknown, commandId: string, sessionId: string | undefined): boolean {
    return result !== null && typeof result === "object" &&
      "inputId" in result && result.inputId === commandId &&
      (!("sessionId" in result) || result.sessionId === sessionId) &&
      (!("commandId" in result) || result.commandId === commandId);
  }

  function matchesFailedCommandReceipt(result: unknown, commandId: string, sessionId: string | undefined): boolean {
    if (result === null || typeof result !== "object" ||
        !("status" in result) || result.status !== "failed" ||
        !("commandId" in result) || result.commandId !== commandId ||
        ("inputId" in result && result.inputId !== undefined)) return false;
    // 已绑定会话的失败回执仍必须回显原会话；创建失败没有 sessionId 可供匹配。
    return sessionId === undefined || ("sessionId" in result && result.sessionId === sessionId);
  }

  // 修复原因（2026-12-27）：直接回执和原键查证的 failed 都是已知裁决。只封写，保留当前观察与重连只读屏障。
  function failedInput(commandId: string) {
    writeDenied = true;
    return new AdmissionDenied(`Service input failed (${commandId}).`);
  }

  async function lookup(sessionId: string | undefined, commandId: string, abort?: AbortSignal) {
    if (!canLookup || sealed || signal.aborted || abort?.aborted) return;
    try {
      const result = await rpc(COMMAND_READ, { workspace, sessionId: sessionId ?? null, commandId }, abort);
      const parsed = lookupSchema.safeParse(result);
      if (!parsed.success) return; // 包括显式 unknown，不当成可重新递交。
      const record = parsed.data;
      // 查证已固定原会话桶；failed 可只回 commandId，但必须逐字核对所有回显键，不能采信 trim 后的值。
      if (record.status === "failed") {
        const raw = result as typeof record;
        if (raw.commandId !== commandId ||
            (raw.sessionId !== undefined && raw.sessionId !== sessionId) ||
            (raw.inputId !== undefined && raw.inputId !== commandId)) return;
        return "failed" as const;
      }
      if (!matchesInputReceipt(result, commandId, record.sessionId) ||
          (record.status !== "accepted" && record.status !== "duplicate")) return;
      if (sessionId && record.sessionId && record.sessionId !== sessionId) return;
      const target = sessionId ?? record.sessionId;
      if (target && sessionIdSchema.safeParse(target).success) {
        return { sessionId: target, commandId, status: record.status };
      }
    } catch {
      // 查询不可用与查无记录都保留原写入的未知状态，由 send 封写并展示原 commandId。
      return;
    }
  }

  // 连接的 input.write 不是任意会话的写许可；两种终端入口都以本次服务端返回的种类为准。
  function isReadOnly(session?: ExternalApiSessionSummary) {
    return Boolean(sealed) || signal.aborted || readOnly || writeDenied || (session !== undefined && observationOnly(session));
  }

  async function send(session: ExternalApiSessionSummary | undefined, text: string, abort?: AbortSignal) {
    if (sealed) throw new ServiceFailure(sealed);
    if (pendingCommand) throw new ServiceFailure("Awaiting an earlier service receipt.");
    if (isReadOnly(session)) throw new ServiceFailure("Read-only service attachment.");
    // 切换开始即撤销旧摘要；未绑定是新建资格的必要条件，但切换中断绝不能恢复这份资格。
    if (session !== boundSession || (!session && bindingGeneration !== 0)) {
      throw new ServiceFailure("No matching service session binding.");
    }
    const sessionId = session?.sessionId;
    if (session && !sessionIdSchema.safeParse(sessionId).success) throw new ServiceFailure("Invalid service session ID.");
    if (!sessionId && !canCreate) throw new ServiceFailure("Session creation is not enabled.");
    if (!text.trim()) throw new ServiceFailure("--prompt requires non-empty text.");
    const commandId = uuidv7();
    const params = sessionId
      ? externalApiInputSendParamsSchema.safeParse({ workspace, sessionId, text, inputId: commandId })
      : externalApiSessionsCreateParamsSchema.safeParse({ workspace, firstInput: { text }, commandId });
    if (!params.success) throw new ServiceFailure("Invalid service input.");
    if (abort?.aborted || signal.aborted) throw new ServiceFailure("Input not submitted.");
    pendingCommand = commandId;
    try {
      const result = await rpc(sessionId ? method.inputSend : method.sessionsCreate, params.data, abort);
      // 修复原因（2026-12-27）：External API 的失败裁决可能只带 commandId；先核对原键再解析成功回执，避免 strict schema 把已知失败误送进 unknown。
      if (matchesFailedCommandReceipt(result, commandId, sessionId)) throw failedInput(commandId);
      const receipt = sessionId
        ? externalApiInputSendResultSchema.parse(result)
        : externalApiSessionsCreateResultSchema.parse(result);
      const admitted = receipt.status === "accepted" || receipt.status === "duplicate";
      if ((sessionId && receipt.sessionId !== sessionId) ||
          (receipt.inputId !== undefined && receipt.inputId !== commandId) ||
          ((sessionId !== undefined || admitted) && !matchesInputReceipt(result, commandId, receipt.sessionId))) {
        throw new ServiceFailure("Service receipt mismatch.");
      }
      if (receipt.status === "rejected" || receipt.status === "stale" || receipt.status === "noop") {
        // 一般的 stale/noop 只裁决本条命令，不能据此推断会话写权发生变化。
        if (receipt.reasonCode === "fault.sessionResident.readonly") writeDenied = true;
        throw new AdmissionDenied(`Service input ${receipt.status} (${commandId}).`);
      }
      if (receipt.status === "failed") throw failedInput(commandId);
      if (!admitted || !receipt.sessionId || !sessionIdSchema.safeParse(receipt.sessionId).success) {
        throw new ServiceFailure("Missing admission receipt.");
      }
      if (!sessionId) bindingGeneration++; // 首次创建已受理，绑定前也不能再提交另一份 firstInput。
      return { sessionId: receipt.sessionId, commandId, status: receipt.status };
    } catch (error) {
      if (error instanceof AdmissionDenied) throw error;
      if (error instanceof RequestDenied) throw seal(error);
      // 只有原连接可按原键查证。查到回执也不隐式重连或把这条失效连接重新开放给下一次写。
      const recovered = await lookup(sessionId, commandId, abort);
      if (recovered === "failed") throw failedInput(commandId);
      if (recovered) {
        sealed = "Receipt verified after interruption. Reattach before sending again.";
        return recovered;
      }
      // 网络中断或无效 ACK 且查证无果，不能证明未执行。只保留标识，不保存或重投草稿。
      unconfirmedCommand = commandId;
      sealed = unknownOutcome(commandId);
      throw new ServiceFailure(sealed, { cause: error });
    } finally {
      pendingCommand = undefined;
    }
  }

  // 断线封写与业务只读是两种不同的状态。显式重挂可重建观察，但不能借新连接
  // 绕开原拒写或结果未知的屏障；只保留查证所需的编号，不保存输入。
  function reconnectPolicy(session: ExternalApiSessionSummary) {
    return {
      readOnly: readOnly || writeDenied || !!unconfirmedCommand || observationOnly(session),
      unconfirmedCommand,
    };
  }

  return { connectionId, readOnly, isReadOnly, canCreate, canResume, read, list, send, events, seal,
    close, reconnectPolicy, pending: () => pendingCommand, failure: () => sealed };
}
