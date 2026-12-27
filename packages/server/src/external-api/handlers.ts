import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import {
  EXTERNAL_API_CAPABILITIES, EXTERNAL_API_ERROR_CODES, EXTERNAL_API_METHODS,
  externalApiApprovalsRespondResultSchema, type ExternalApiApprovalsRespondParams, type ExternalApiApprovalsRespondResult,
  externalApiEventsReadResultSchema, type ExternalApiEventsReadParams, type ExternalApiEventsReadResult,
  externalApiEventsSubscribeResultSchema, type ExternalApiEventsSubscribeResult,
  externalApiEventsUnsubscribeParamsSchema, type ExternalApiEventsUnsubscribeParams,
  externalApiEventsUnsubscribeResultSchema, type ExternalApiEventsUnsubscribeResult,
  externalApiInputSendParamsSchema, type ExternalApiInputSendParams,
  externalApiInputSendResultSchema, type ExternalApiInputSendResult,
  externalApiServerInfoParamsSchema, externalApiServerInfoResultSchema, type ExternalApiServerInfoResult,
  externalApiSessionsCompactParamsSchema, type ExternalApiSessionsCompactParams,
  externalApiSessionsCompactResultSchema, type ExternalApiSessionsCompactResult,
  externalApiSessionsCreateParamsSchema, type ExternalApiSessionsCreateParams,
  externalApiSessionsCreateResultSchema, type ExternalApiSessionsCreateResult,
  externalApiSessionsListParamsSchema, type ExternalApiSessionsListParams,
  externalApiSessionsListResultSchema, type ExternalApiSessionsListResult,
  externalApiSessionsReadParamsSchema, type ExternalApiSessionsReadParams,
  externalApiSessionsReadResultSchema, type ExternalApiSessionsReadResult,
  externalApiSessionsStopParamsSchema, type ExternalApiSessionsStopParams,
  externalApiSessionsStopResultSchema, type ExternalApiSessionsStopResult,
  type ExternalApiPendingApproval, type ExternalApiSessionSummary, type ExternalApiWorkspaceTarget,
  type ZCodePendingPermission, type ZCodeSessionInfo, type ZCodeSessionStateSnapshot,
} from "@zcode/shared";
import {
  COMMAND_QUERY_UNAVAILABLE_REASON, MAX_PERMISSION_FEEDBACK_CHARS,
  commandAckSchema, commandsQueryResultSchema, parseCommandEnvelope,
  committedPermissionGrantMode, permissionGrantMode,
  type PendingInteraction, type CommandAck, type CommandEnvelope, type CommandKey, type CommandPayloadMap,
} from "@zcode/shared/zcode-protocol-v4";
import type { IZCodeAgentService } from "@zcode/services";
import type { z } from "zod";
import {
  assertSessionTarget, externalClientId, openExternalApiScope, waitForExternalResult, type ExternalApiScopeFactory,
} from "./connections.js";
import { ExternalApiRequestError } from "./errors.js";
import {
  createExternalApiSubscriptionManager,
  openExternalApiObservation,
  readExternalApiEventPage,
  readExternalApiWatermark,
  type ExternalApiSubscriptionManager,
} from "./subscriptions.js";
import {
  EXTERNAL_API_SERVER_CAPABILITIES as serverCaps,
  EXTERNAL_API_SERVER_METHODS as serverMethods,
  externalApiIdSchema,
  externalApiPermissionRespondParamsSchema,
  externalApiCommandReadParamsSchema,
  externalApiCommandReadResultSchema,
  externalApiEventPageParamsSchema,
  externalApiSubscriptionParamsSchema,
  externalApiOwnerReadParamsSchema,
  externalApiQueueResultSchema,
  externalApiQueueItemParamsSchema,
  externalApiQueueEditParamsSchema,
  externalApiQueueReorderParamsSchema,
  externalApiQueueAutoDrainParamsSchema,
  externalApiInteractionsResultSchema,
  externalApiInteractionRespondParamsSchema,
  externalApiRenameParamsSchema,
  externalApiResumeResultSchema,
  type ExternalApiHandler,
  type ExternalApiCommandReadParams,
  type ExternalApiHandlerContext,
  type ExternalApiHandlers,
  type ExternalApiRenameParams,
} from "./types.js";

/** 外部 API 只依赖既有服务能力，不复制会话/权限/队列实现。 */
export type ExternalApiServicePort = Pick<
  IZCodeAgentService,
  "listSessions" | "readSession" | "readSessionEvents" | "sendConversationCommandV4"
> & Partial<Pick<IZCodeAgentService,
  "queryConversationCommandsV4" | "subscribeConversationV4" | "unsubscribeConversationV4" |
  "onDynamicConversationFrame" | "onAgentRuntimeLifecycle" | "onDynamicSessionLifecycle" |
  "setConnectionFlowStateV4" | "getWorkspaceRuntimeIdentity"
>>;

export interface CreateExternalApiServiceHandlersOptions {
  service: ExternalApiServicePort;
  /** 仅宿主可绑定完整远端目标。字符串只授权本机，不能根据相同 cwd 代替远端身份。 */
  allowedWorkspaces?: readonly (string | ExternalApiWorkspaceTarget)[];
  /** Source Server 启动时解析出的本机路径 → 项目键，不接受外部客户端指定。 */
  localWorkspaceIdentities?: ReadonlyMap<string, string>;
  /** 两个独立入口都注入 terminal-client facade；嵌入端可以提供已裁剪的命令端口。 */
  createScope?: ExternalApiScopeFactory;
  serverVersion?: string;
  now?: () => number;
  createCommandId?: () => string;
  /** 缺省由本工厂创建；测试/入口可注入以检查订阅生命周期或在关闭时 dispose。 */
  subscriptions?: ExternalApiSubscriptionManager;
}

export function resolveExternalApiAllowedWorkspaces(
  env: Record<string, string | undefined> = process.env,
  fallback: string = process.cwd(),
): string[] {
  const configured = env["ZCODE_SERVER_WORKSPACE"]?.trim();
  return [configured || fallback];
}

/** 两个生产入口共用宿主策略；传输层只拿到处理表和能力上限，不能另开裸命令出口。 */
export async function createExternalApiHostOptions(
  service: IZCodeAgentService,
  createScope: (context: Parameters<ExternalApiScopeFactory>[0], owner: AbortSignal) => ReturnType<ExternalApiScopeFactory>,
  resolveIdentity?: (path: string) => Promise<string>,
) {
  const allowedWorkspaces = resolveExternalApiAllowedWorkspaces().map((path) => resolve(path));
  const localWorkspaceIdentities = new Map<string, string>();
  if (resolveIdentity) {
    for (const path of allowedWorkspaces) {
      const key = (await resolveIdentity(path)).trim();
      if (!key) throw new Error("External API workspace identity is unavailable");
      localWorkspaceIdentities.set(path, key);
    }
  }
  const configured = process.env["ZCODE_EXTERNAL_API_CAPABILITIES"];
  return {
    ...(configured !== undefined
      ? { supportedCapabilities: configured.split(",").map((name) => name.trim()).filter(Boolean) }
      : {}),
    handlers: createExternalApiServiceHandlers({
      service, allowedWorkspaces, localWorkspaceIdentities,
      createScope(context, owner) {
        if (!owner || owner.aborted) throw new Error("External API connection is not active");
        return createScope(context, owner);
      },
    }),
  };
}

function normalizeWorkspacePath(value: string): string {
  const normalized = resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function bindWorkspaces(
  entries: readonly (string | ExternalApiWorkspaceTarget)[],
  identities?: ReadonlyMap<string, string>,
) {
  const local = new Map<string, ExternalApiWorkspaceTarget>();
  const remote: ExternalApiWorkspaceTarget[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (!entry.trim()) continue;
      const workspacePath = resolve(entry);
      const workspaceIdentity = identities?.get(workspacePath);
      local.set(normalizeWorkspacePath(entry), { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
    } else if (entry.workspacePath.trim() && entry.workspaceIdentity?.trim() && entry.remoteSessionId?.trim()) {
      remote.push({
        workspacePath: entry.workspacePath,
        workspaceIdentity: entry.workspaceIdentity.trim(),
        remoteSessionId: entry.remoteSessionId.trim(),
      });
    } else {
      throw new Error("External API remote binding requires path, identity and remoteSessionId");
    }
  }
  return (requested: ExternalApiWorkspaceTarget): ExternalApiWorkspaceTarget => {
    // 原来只检查路径，随后却把任意身份交给 Host。匹配后只转发受信配置，不传播请求别名。
    const { workspacePath, workspaceIdentity, remoteSessionId } = requested;
    if (remoteSessionId !== undefined) {
      const bound = remote.find((item) => item.workspacePath === workspacePath &&
        item.workspaceIdentity === workspaceIdentity && item.remoteSessionId === remoteSessionId);
      if (bound) return { ...bound };
    } else {
      const bound = local.get(normalizeWorkspacePath(workspacePath));
      // 修复原因（2026-12-27）：宿主已解析 canonical identity 时，之前只接受缺省 identity 或等于路径，
      // 导致合法本地请求被拒；反过来不能接受未绑定的显式 identity，避免请求方伪造项目身份。
      if (bound && (workspaceIdentity === undefined || workspaceIdentity === bound.workspaceIdentity)) {
        return { ...bound };
      }
    }
    throw ExternalApiRequestError.workspaceForbidden(workspacePath);
  };
}

type OwnerReadParams = z.infer<typeof externalApiOwnerReadParamsSchema>;
type OwnerObservation = Awaited<ReturnType<typeof openExternalApiObservation>>;
type OwnerSnapshot = NonNullable<OwnerObservation["initial"]>;
type Interaction = z.infer<typeof externalApiInteractionsResultSchema>["interactions"][number];

// 修复原因（2026-12-27）：先按完整快照排除重号，再过滤隐藏项；不能把重号的敏感问题误当成可答审批。
function unambiguous<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) ambiguous.add(key);
    seen.add(key);
  }
  return items.filter((item) => !ambiguous.has(keyOf(item)));
}

function permissionKey(id: string): string {
  return id === "allow_once" ? "allowOnce" : id === "allow_project" ? "allowAlways" : id;
}

function publicOptions<T extends { optionId: string; kind?: string; response?: { decision: string } }>(items: readonly T[]): T[] {
  // 修复原因（2026-12-27）：新旧 ID 同时出现时两个方向都不唯一。会话免确认不能当成项目授权。
  return unambiguous(items, ({ optionId, kind }) => kind ? permissionKey(optionId) : optionId)
    .filter(({ optionId, kind, response }) => {
      if (!externalApiIdSchema.safeParse(optionId).success || permissionGrantMode(optionId)) return false;
      if (!kind) return true;
      const key = permissionKey(optionId);
      const allows = !response || response.decision === "allow";
      if (key === "allowOnce") return allows && (kind === "allowOnce" || kind === "allow_once");
      if (key === "allowAlways") return allows && (kind === "allowAlways" || kind === "allow_always");
      if (key === "allowSession") return allows && (kind === "allowAlways" || kind === "allow_session");
      if (key === "deny") return kind === "deny" && (!response || response.decision === "deny");
      return true;
    });
}

function isUserInputTool(name: string): boolean {
  return name === "AskUserQuestion" || name === "ExitPlanMode" || name === "McpElicitation";
}

function projectInteraction({ interactionId, payload }: PendingInteraction): Interaction | undefined {
  if (!externalApiIdSchema.safeParse(interactionId).success) return undefined;
  // 只展示外部应答面能消费的字段，不透出凭据输入、原始工具参数或权限模式升级选项。
  if (payload.kind === "permission") {
    if (isUserInputTool(payload.toolName)) return undefined;
    const options = publicOptions(payload.options);
    if (!options.length) return undefined;
    return {
      interactionId, kind: payload.kind, prompt: payload.summary, toolName: payload.toolName,
      freeText: payload.freeText === true,
      options: options.map(({ optionId, label }) => ({ optionId, label })),
    };
  }
  if (payload.kind !== "userInput" || payload.sensitive) return undefined;
  // ExitPlanMode 在 owner 中也投影为 userInput，单靠 kind 会把计划审批错授给普通提问端。
  const schema = payload.schema;
  if (payload.toolName === "ExitPlanMode" || (schema && typeof schema === "object" &&
      "interaction" in schema && schema.interaction === "plan_approval")) return undefined;
  return {
    interactionId, kind: payload.kind, prompt: payload.prompt, toolName: payload.toolName,
    freeText: payload.freeText,
    options: publicOptions(payload.options ?? []).map(({ optionId, label }) => ({ optionId, label })),
    questions: payload.questions?.map(({ header, question, multiSelect, options }) => ({
      header, question, multiSelect,
      options: options.map(({ value, label, description }) => ({ value, label, description })),
    })),
  };
}

function publicInteractions(snapshot: OwnerSnapshot): Interaction[] {
  return unambiguous(snapshot.pendingInteractions, (item) => item.interactionId)
    .map(projectInteraction).filter((item) => item !== undefined);
}

function validateAnswer(snapshot: OwnerSnapshot, kind: Interaction["kind"], params: ExternalApiApprovalsRespondParams) {
  const interaction = publicInteractions(snapshot).find((item) => item.interactionId === params.interactionId);
  const { freeText, action, content } = params.answer;
  let { optionId } = params.answer;
  if (kind === "permission") {
    // 修复原因（2026-12-27）：只允许从旧读投影映射到已核对种类的唯一 owner 选项，不能反向猜测。
    if (optionId && !interaction?.options.some((option) => option.optionId === optionId)) {
      optionId = permissionKey(optionId);
    }
    if (freeText !== undefined && freeText.length > MAX_PERMISSION_FEEDBACK_CHARS) {
      throw ExternalApiRequestError.invalidRequest("Permission feedback exceeds the owner limit");
    }
  }
  if (!interaction || interaction.kind !== kind || permissionGrantMode(optionId) ||
      (optionId && !interaction.options.some((option) => option.optionId === optionId)) ||
      (freeText !== undefined && (!interaction.freeText || !freeText.trim() || (kind === "userInput" && optionId !== undefined))) ||
      (action && (kind !== "userInput" || optionId !== undefined || freeText !== undefined)) ||
      (content !== undefined && action !== "accept") || (kind === "permission" && !optionId)) {
    throw ExternalApiRequestError.invalidRequest("Answer does not match an available interaction");
  }
  return optionId === params.answer.optionId ? params.answer : { ...params.answer, optionId };
}

function mapSessionSummary(info: ZCodeSessionInfo): ExternalApiSessionSummary {
  return {
    sessionId: info.sessionId,
    title: info.title,
    sessionKind: info.sessionKind,
    mode: info.mode,
    status: info.status,
    ...(info.parentSessionId !== undefined ? { parentSessionId: info.parentSessionId } : {}),
    createdAt: info.createdAt,
    updatedAt: info.updatedAt,
  };
}

function mapPendingApproval(permission: ZCodePendingPermission): ExternalApiPendingApproval {
  return {
    // 既有权限 requestId 与 v4 resolveInteraction.interactionId 同源。
    interactionId: permission.requestId,
    toolCallId: permission.toolCallId,
    toolName: permission.toolName,
    reason: permission.reason,
    riskLevel: permission.riskLevel,
    options: publicOptions(permission.options).map((option) => ({
      optionId: option.optionId,
      kind: option.kind,
      name: option.name,
      ...(option.description !== undefined ? { description: option.description } : {}),
    })),
  };
}

function mapSnapshotToReadResult(
  snapshot: ZCodeSessionStateSnapshot,
  workspace: ExternalApiWorkspaceTarget,
  sessionId: string,
): ExternalApiSessionsReadResult {
  assertSessionTarget(workspace, snapshot.session, sessionId);
  if (snapshot.projection.sessionId !== sessionId) {
    throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.invalidResponse, "Projection target mismatch");
  }
  return {
    session: mapSessionSummary(snapshot.session),
    projection: {
      status: snapshot.projection.status,
      mode: snapshot.projection.mode,
      turnCount: snapshot.projection.turnCount,
      totalTokenCount: snapshot.projection.totalTokenCount,
      contextUsed: snapshot.projection.contextUsed,
      contextWindow: snapshot.projection.contextWindow,
      // 旧 pendingPermissions 也收录等待用户输入的事件。按 V4 product-projection 的
      // 分类排除这些工具，避免 read/resume 展示 approvals/respond 无法应答的选项。
      pendingApprovals: unambiguous(snapshot.projection.pendingPermissions, (item) => item.requestId)
        .filter(({ requestId, toolName }) => externalApiIdSchema.safeParse(requestId).success && !isUserInputTool(toolName))
        .map(mapPendingApproval)
        .filter((approval) => approval.options.length > 0),
    },
  };
}

// 修复原因（2026-12-27）：原键查询也会收到内部命令的 ACK。错桶、矛盾的成功结果或未决事实都不能变成确认。
function confirmedReceipt(
  key: (CommandKey & Pick<CommandEnvelope, "clientId">) | CommandEnvelope,
  ack: CommandAck,
): boolean {
  const { commandId, sessionId } = key;
  if (ack.commandId !== commandId || !Number.isSafeInteger(ack.revisionAtDecision) || ack.revisionAtDecision < 0 ||
      ack.reasonCode === COMMAND_QUERY_UNAVAILABLE_REASON || ack.reasonCode === "fault.command.outcomeUnknown" ||
      committedPermissionGrantMode(ack.reasonCode)) return false;

  const direct = "type" in key ? key : undefined;
  const success = ack.status === "accepted" || ack.status === "duplicate";
  const { result } = ack;
  if (!result) {
    // 修复原因（2026-12-27）：CommandInbox 的普通控制命令允许 accepted/duplicate 不携带 result；
    // 只有创建和输入需要结果证明，不能把无结果的控制 ACK 错判成丢失副作用。
    return !success || (direct !== undefined && sessionId !== null && isOrdinaryExternalControl(direct.type));
  }
  switch (result.type) {
    case "createSession": {
      if (!success || sessionId !== null || !externalApiIdSchema.safeParse(result.sessionId).success ||
          (result.input && result.input.inputId !== commandId)) return false;
      if (!direct) return true; // 单键查询没有原始正文，不能凭空补出首输入或预分配 ID。
      const create = direct.payload as CommandPayloadMap["createSession"];
      return direct.type === "createSession" && (!create.sessionId || create.sessionId === result.sessionId) &&
        Boolean(create.firstInput) === Boolean(result.input);
    }
    case "inputAccepted":
      return success && sessionId !== null && (!direct || direct.type === "sendText") && result.inputId === commandId;
    case "inputDisposition":
      // 重启丢弃可以是普通输入、首输入或排队压缩的确定失败，不是新的一次准入。
      return ack.status === "failed" && (!direct || direct.type === "sendText" || direct.type === "compact" ||
        (direct.type === "createSession" && Boolean((direct.payload as CommandPayloadMap["createSession"]).firstInput)));
    case "resolveInteraction": {
      // 修复原因（2026-12-27）：同键查账也可能返回内部客户端的交互裁决，不能借用其身份或模式切换结果。
      const { clientId, optionId } = result.resolvedBy;
      if (!success || sessionId === null || clientId !== key.clientId || permissionGrantMode(optionId) ||
          (optionId !== undefined && !externalApiIdSchema.safeParse(optionId).success)) return false;
      if (!direct) return true; // 查询只有原键和握手身份，不能推断第一次提交的选项。
      return direct.type === "resolveInteraction" &&
        optionId === (direct.payload as CommandPayloadMap["resolveInteraction"]).answer.optionId;
    }
    default:
      // 派生、模式切换等未开放结果不能作为外部命令成功证据。
      return false;
  }
}

function commandUnknown(envelope: CommandEnvelope): ExternalApiRequestError {
  return new ExternalApiRequestError(
    "command_outcome_unknown",
    "Command outcome is unknown; confirm the original command before retrying",
    { sessionId: envelope.sessionId, commandId: envelope.commandId },
  );
}

function isOrdinaryExternalControl(type: CommandEnvelope["type"]): boolean {
  switch (type) {
    case "stop":
    case "compact":
    case "renameSession":
    case "editQueueItem":
    case "reorderQueueItem":
    case "deleteQueueItem":
    case "sendQueuedNow":
    case "setAutoDrain":
    case "resolveInteraction":
      return true;
    default:
      return false;
  }
}

function mapAckExtra(ack: CommandAck): Pick<CommandAck, "status" | "reasonCode" | "message"> {
  return {
    status: ack.status,
    ...(ack.reasonCode !== undefined ? { reasonCode: ack.reasonCode } : {}),
    ...(ack.message !== undefined ? { message: ack.message } : {}),
  };
}

function createUuidV7(now: number): string {
  const bytes = randomBytes(16);
  const timestamp = BigInt(now);
  bytes[0] = Number((timestamp >> 40n) & 0xffn);
  bytes[1] = Number((timestamp >> 32n) & 0xffn);
  bytes[2] = Number((timestamp >> 24n) & 0xffn);
  bytes[3] = Number((timestamp >> 16n) & 0xffn);
  bytes[4] = Number((timestamp >> 8n) & 0xffn);
  bytes[5] = Number(timestamp & 0xffn);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createExternalApiServiceHandlers(
  options: CreateExternalApiServiceHandlersOptions,
): ExternalApiHandlers {
  const { service, createScope } = options;
  const now = options.now ?? Date.now;
  const createCommandId = options.createCommandId ?? (() => createUuidV7(now()));
  const subscriptions = options.subscriptions ?? createExternalApiSubscriptionManager();
  const workspaces = options.allowedWorkspaces ?? resolveExternalApiAllowedWorkspaces();
  const resolveTarget = bindWorkspaces(workspaces, options.localWorkspaceIdentities);
  // 空授权集没有可达的业务目标，不能只因端口存在就对外公布能力。
  const authorized = workspaces.some((entry) => typeof entry !== "string" || Boolean(entry.trim()));
  // 修复原因（2026-12-27）：端口被撤销后不能凭建表时缓存的布尔值继续授权，读写组也不能互相借能力。
  const hasList = () => authorized && typeof service.listSessions === "function";
  const scoped = () => typeof createScope === "function" && hasList();
  const canWrite = () => scoped() && typeof service.sendConversationCommandV4 === "function";
  const canObserve = () => scoped() && typeof service.subscribeConversationV4 === "function" &&
    typeof service.unsubscribeConversationV4 === "function" && typeof service.setConnectionFlowStateV4 === "function" &&
    typeof service.onDynamicConversationFrame === "function" && typeof service.onDynamicSessionLifecycle === "function" &&
    typeof service.onAgentRuntimeLifecycle === "function";
  const canReadSession = () => hasList() && typeof service.readSession === "function" && (!createScope || canObserve());
  const canResume = () => canObserve() && canReadSession() && typeof service.getWorkspaceRuntimeIdentity === "function";
  const canReadEvents = () => authorized && typeof service.readSessionEvents === "function" && (!createScope || canResume());

  function requireScope() {
    if (!createScope) throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.capabilityUnavailable, "No terminal scope");
    return createScope;
  }

  // 唯一命令出口。未绑定的基础服务不能作为降级写路径，已提交命令也绝不因断流重发。
  async function submit(
    context: ExternalApiHandlerContext,
    workspace: ExternalApiWorkspaceTarget,
    command: Pick<CommandEnvelope, "commandId" | "sessionId" | "type" | "payload" | "baseRevision">,
    observer?: OwnerObservation,
  ): Promise<CommandAck> {
    // 修复原因（2026-12-27）：所有写方法共用握手身份，调用者原键不改写；不能由各方法另行指定 clientId。
    const envelope: CommandEnvelope = { ...command, clientId: externalClientId(context.connection), issuedAt: now() };
    const parsed = parseCommandEnvelope(envelope);
    if (!parsed.ok || !externalApiIdSchema.safeParse(envelope.commandId).success) {
      throw ExternalApiRequestError.invalidRequest("Invalid external command");
    }
    const target = envelope.sessionId === null ? undefined : {
      ...workspace, sessionId: envelope.sessionId,
      ...(envelope.type === "stop" ? { runtimePolicy: "existing-only" as const } : {}),
    };
    const scope = observer ? undefined : await openExternalApiScope(requireScope(), context.connection, context.signal, target);
    try {
      const port = observer?.service ?? scope?.service;
      if (typeof port?.sendConversationCommandV4 !== "function") {
        throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.capabilityUnavailable, "No command port");
      }
      observer?.assertCurrent();
      context.signal?.throwIfAborted();
      let ack: CommandAck;
      try {
        // 修复原因（2026-12-27）：Host RPC 没有 signal 入参，连接关闭时必须只停止等待外部回执；底层命令继续由既有准入结算，不能取消或重投。
        ack = commandAckSchema.parse(await waitForExternalResult(
          port.sendConversationCommandV4({ ...workspace, envelope: parsed.envelope }), context.signal,
        ));
        // 修复原因（2026-12-27）：提交后若原交互所在的观察者已换代，迟到回执不能解答新一代交互。
        observer?.assertCurrent();
      } catch (error) {
        // SourceSessionWrites 在调用底层 send 之前拒绝非 owner。只识别精确拒绝码，
        // 其他异常不能证明命令没到 CLI，尤其不能换 scope 重试或直调裸服务。
        if (error instanceof Error && error.message === "fault.sessionResident.readonly") {
          throw new ExternalApiRequestError("fault.sessionResident.readonly", "Another connection owns session writes", {
            sessionId: envelope.sessionId, commandId: envelope.commandId,
          });
        }
        throw commandUnknown(envelope);
      }
      if (!confirmedReceipt(parsed.envelope, ack)) throw commandUnknown(envelope);
      return ack;
    } finally {
      await scope?.dispose().catch(() => process.emitWarning("External API command scope cleanup failed"));
    }
  }

  async function withOwnerSnapshot<T>(
    params: OwnerReadParams,
    context: ExternalApiHandlerContext,
    use: (snapshot: OwnerSnapshot, workspace: ExternalApiWorkspaceTarget, observer: OwnerObservation) => T | Promise<T>,
    liveOnly = false,
  ): Promise<T> {
    const workspace = resolveTarget(params.workspace);
    const target = { ...workspace, sessionId: params.sessionId };
    const observer = await openExternalApiObservation(requireScope(), context.connection, target, context.signal, { liveOnly });
    try {
      observer.assertCurrent();
      return await use(observer.initial, workspace, observer);
    } finally {
      await observer.dispose().catch(() => process.emitWarning("External API owner scope cleanup failed"));
    }
  }

  function queueCommand(type: "editQueueItem" | "reorderQueueItem" | "deleteQueueItem" | "sendQueuedNow" | "setAutoDrain",
    paramsSchema: z.ZodType): ExternalApiHandler {
    return {
      // CAS 来自调用者，命令本身不挂接观察者，也不应隐式要求读取权限。
      get available() { return canWrite(); },
      requiredCapability: serverCaps.queueWrite,
      paramsSchema, resultSchema: externalApiSessionsCompactResultSchema,
      async handle(raw, context) {
        // 每个方法都有独立 strict schema；只转发已验字段，CAS 不从最新快照偷补。
        const { workspace, sessionId, commandId, baseRevision, ...payload } = raw as OwnerReadParams & {
          commandId: string; baseRevision?: number;
        };
        const ack = await submit(context, resolveTarget(workspace), {
          type, commandId, sessionId, payload,
          ...(baseRevision !== undefined ? { baseRevision } : {}),
        });
        return { sessionId, ...mapAckExtra(ack) };
      },
    };
  }

  function respond(kind: Interaction["kind"]): ExternalApiHandler {
    const approval = kind === "permission";
    return {
      get available() { return canWrite() && canReadSession(); },
      requiredCapability: approval ? serverCaps.approvalsRespond : serverCaps.interactionsRespond,
      paramsSchema: approval ? externalApiPermissionRespondParamsSchema : externalApiInteractionRespondParamsSchema,
      resultSchema: externalApiApprovalsRespondResultSchema,
      async handle(raw, context): Promise<ExternalApiApprovalsRespondResult> {
        const params = raw as ExternalApiApprovalsRespondParams;
        const { sessionId, interactionId } = params;
        return withOwnerSnapshot(params, context, async (snapshot, workspace, observer) => {
          const answer = validateAnswer(snapshot, kind, params);
          const ack = await submit(context, workspace, {
            commandId: params.commandId ?? createCommandId(), sessionId, type: "resolveInteraction", payload: { interactionId, answer },
          }, observer);
          return { sessionId, interactionId, ...mapAckExtra(ack) };
        }, true);
      },
    };
  }

  async function openEventSource(
    context: ExternalApiHandlerContext,
    params: ExternalApiEventsReadParams & { eventEpoch?: string },
  ) {
    const target = { ...resolveTarget(params.workspace), sessionId: params.sessionId };
    const observer = createScope
      ? await openExternalApiObservation(createScope, context.connection, target, context.signal, { afterSeq: params.afterSeq })
      : undefined;
    try {
      const boundary = observer ? (await readExternalApiWatermark(observer, target, params)).boundary : undefined;
      return {
        observer,
        readEvents: (request: Pick<ExternalApiEventsReadParams, "afterSeq" | "limit">) =>
          readExternalApiEventPage(observer?.service ?? service, target, request, boundary, context.signal),
      };
    } catch (error) {
      await observer?.dispose();
      throw error;
    }
  }

  return {
    [EXTERNAL_API_METHODS.serverInfo]: {
      paramsSchema: externalApiServerInfoParamsSchema,
      resultSchema: externalApiServerInfoResultSchema,
      handle(_params, { connection }): ExternalApiServerInfoResult {
        return {
          serverVersion: connection.serverVersion,
          protocolVersion: connection.protocolVersion,
          connectionId: connection.connectionId,
          capabilities: [...connection.capabilities],
          enabledCapabilities: [...connection.enabledCapabilities],
        };
      },
    },

    [EXTERNAL_API_METHODS.sessionsList]: {
      get available() { return canReadSession(); },
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsRead,
      paramsSchema: externalApiSessionsListParamsSchema,
      resultSchema: externalApiSessionsListResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsListResult> {
        const params = rawParams as ExternalApiSessionsListParams;
        const workspace = resolveTarget(params.workspace);
        if (params.sessionIds?.length === 0) return { sessions: [] };
        const requested = params.sessionIds && new Set(params.sessionIds);
        const sessions = await waitForExternalResult(service.listSessions({
          ...workspace,
          runtimePolicy: "existing-only",
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.sessionIds !== undefined ? { sessionIds: params.sessionIds } : {}),
        }), context.signal);
        // 修复原因（2026-12-27）：仅核对项目键无法发现串入同项目其他会话的回包，也不能按出现顺序消解重号。
        const seen = new Set<string>();
        return { sessions: sessions.map((session) => {
          assertSessionTarget(workspace, session);
          // 修复原因（2026-12-27）：历史 ID 的原串由列表结果 schema 校验，不能套用筛选请求的长度上限。
          if ((requested && !requested.has(session.sessionId)) || seen.has(session.sessionId)) {
            throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.invalidResponse, "Unexpected session in list");
          }
          seen.add(session.sessionId);
          return mapSessionSummary(session);
        }) };
      },
    },

    [EXTERNAL_API_METHODS.sessionsRead]: {
      get available() { return canReadSession(); },
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsRead,
      paramsSchema: externalApiSessionsReadParamsSchema,
      resultSchema: externalApiSessionsReadResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsReadResult> {
        const params = rawParams as ExternalApiSessionsReadParams;
        const workspace = resolveTarget(params.workspace);
        const target = { ...workspace, sessionId: params.sessionId };
        const observer = createScope ? await openExternalApiObservation(createScope, context.connection, target, context.signal) : undefined;
        try {
          const request = (observer?.service ?? service).readSession({
            ...target, messageLimit: params.messageLimit ?? 1, runtimePolicy: "existing-only",
          });
          const snapshot = observer ? await observer.wait(request) : await waitForExternalResult(request, context.signal);
          await observer?.verifyRuntime();
          observer?.assertCurrent();
          return mapSnapshotToReadResult(snapshot, workspace, params.sessionId);
        } finally {
          await observer?.dispose();
        }
      },
    },

    [serverMethods.sessionsResume]: {
      requiredCapability: serverCaps.sessionsResume,
      get available() { return canResume(); },
      paramsSchema: externalApiSessionsReadParamsSchema,
      resultSchema: externalApiResumeResultSchema,
      async handle(raw, context) {
        const params = raw as ExternalApiSessionsReadParams;
        const workspace = resolveTarget(params.workspace);
        const target = { ...workspace, sessionId: params.sessionId };
        const observer = await openExternalApiObservation(requireScope(), context.connection, target, context.signal);
        try {
          const { snapshot, eventEpoch } = await readExternalApiWatermark(observer, target, {}, params.messageLimit);
          return {
            ...mapSnapshotToReadResult(snapshot, workspace, params.sessionId),
            eventEpoch,
            eventSeq: snapshot.runtime.eventSeq,
            stateRevision: snapshot.runtime.stateRevision,
            activeTurnId: snapshot.runtime.activeTurnId,
          };
        } finally {
          await observer.dispose();
        }
      },
    },

    [serverMethods.sessionsRename]: {
      requiredCapability: serverCaps.sessionsRename,
      get available() { return canWrite(); },
      paramsSchema: externalApiRenameParamsSchema,
      resultSchema: externalApiSessionsCompactResultSchema,
      async handle(raw, context) {
        const { workspace, commandId, sessionId, title } = raw as ExternalApiRenameParams;
        const ack = await submit(context, resolveTarget(workspace), {
          commandId, sessionId, type: "renameSession", payload: { title },
        });
        return { sessionId, ...mapAckExtra(ack) };
      },
    },

    [serverMethods.commandsRead]: {
      requiredCapability: serverCaps.commandsRead,
      get available() { return scoped() && typeof service.queryConversationCommandsV4 === "function"; },
      paramsSchema: externalApiCommandReadParamsSchema,
      resultSchema: externalApiCommandReadResultSchema,
      async handle(raw, context) {
        const { sessionId, commandId, workspace } = raw as ExternalApiCommandReadParams;
        const target = resolveTarget(workspace);
        const scope = await openExternalApiScope(requireScope(), context.connection, context.signal,
          sessionId === null ? undefined : { ...target, sessionId });
        try {
          const key = { sessionId, commandId };
          const response = commandsQueryResultSchema.safeParse(await waitForExternalResult(
            scope.service.queryConversationCommandsV4({ ...target, commands: [key] }), context.signal,
          ));
          const item = response.success && response.data.results.length === 1 ? response.data.results[0] : undefined;
          const receiptKey = { ...key, clientId: externalClientId(context.connection) };
          if (!item || item.key.sessionId !== sessionId || item.key.commandId !== commandId ||
              item.result === "unknown" || !confirmedReceipt(receiptKey, item.result)) {
            return { commandId, status: "unknown" };
          }
          const { result, status, reasonCode } = item.result;
          return {
            commandId, status, reasonCode,
            ...(result?.type === "createSession" ? { sessionId: result.sessionId, inputId: result.input?.inputId } : {}),
            ...(result?.type === "inputAccepted" ? { inputId: result.inputId } : {}),
          };
        } catch {
          // 修复原因（2026-12-27）：查账 RPC 中断只说明没有可用凭据，不代表原命令失败或可以重发。
          context.signal?.throwIfAborted();
          return { commandId, status: "unknown" };
        } finally {
          await scope.dispose().catch(() => process.emitWarning("External API query scope cleanup failed"));
        }
      },
    },

    [EXTERNAL_API_METHODS.sessionsCreate]: {
      get available() { return canWrite(); },
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsCreateParamsSchema,
      resultSchema: externalApiSessionsCreateResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsCreateResult> {
        const params = rawParams as ExternalApiSessionsCreateParams;
        const workspace = resolveTarget(params.workspace);
        // 创建固定走全局桶；预分配 ID 只进 payload，不能当成已经存在的目标会话。
        const ack = await submit(context, workspace, {
          commandId: params.commandId ?? createCommandId(), sessionId: null, type: "createSession",
          payload: {
            workspaceId: workspace.workspaceIdentity?.trim() || workspace.workspacePath,
            ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
            ...(params.firstInput ? { firstInput: { text: params.firstInput.text } } : {}),
          },
        });
        const created = ack.result?.type === "createSession" ? ack.result : undefined;
        return {
          ...(created?.sessionId !== undefined ? { sessionId: created.sessionId } : {}),
          ...(created?.input?.inputId !== undefined ? { inputId: created.input.inputId } : {}),
          ...mapAckExtra(ack),
        };
      },
    },

    [EXTERNAL_API_METHODS.sessionsStop]: {
      get available() { return canWrite(); },
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsStopParamsSchema,
      resultSchema: externalApiSessionsStopResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsStopResult> {
        const { workspace, commandId, sessionId, expectedForegroundExecutionId } = rawParams as ExternalApiSessionsStopParams;
        // 只传调用方看到的那次执行，换轮由 runtime 判 noop；不能重读当前轮补目标。
        const ack = await submit(context, resolveTarget(workspace), {
          commandId: commandId ?? createCommandId(), sessionId, type: "stop", payload: { expectedForegroundExecutionId },
        });
        return { sessionId, ...mapAckExtra(ack) };
      },
    },

    [EXTERNAL_API_METHODS.sessionsCompact]: {
      get available() { return canWrite(); },
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsCompactParamsSchema,
      resultSchema: externalApiSessionsCompactResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsCompactResult> {
        const { workspace, commandId, sessionId } = rawParams as ExternalApiSessionsCompactParams;
        // 不暴露模型/配置面：省略 modelSelection，由 CLI 在接收边界固定当前 Session Selection。
        const ack = await submit(context, resolveTarget(workspace), {
          commandId: commandId ?? createCommandId(), sessionId, type: "compact", payload: {},
        });
        return { sessionId, ...mapAckExtra(ack) };
      },
    },

    [EXTERNAL_API_METHODS.eventsRead]: {
      get available() { return canReadEvents(); },
      requiredCapability: EXTERNAL_API_CAPABILITIES.eventsRead,
      paramsSchema: externalApiEventPageParamsSchema,
      resultSchema: externalApiEventsReadResultSchema,
      async handle(rawParams, context): Promise<ExternalApiEventsReadResult> {
        const params = rawParams as z.infer<typeof externalApiEventPageParamsSchema>;
        const source = await openEventSource(context, params);
        try {
          return { events: await source.readEvents(params) };
        } finally {
          await source.observer?.dispose();
        }
      },
    },

    [EXTERNAL_API_METHODS.eventsSubscribe]: {
      // 管理器会在 transport 之外被释放：新握手和存量请求都须检查，而非只在建表时取一次值。
      get available() {
        return canReadEvents() && !subscriptions.disposed && typeof subscriptions.subscribe === "function" &&
          typeof subscriptions.unsubscribe === "function";
      },
      requiredCapability: EXTERNAL_API_CAPABILITIES.eventsSubscribe,
      paramsSchema: externalApiSubscriptionParamsSchema,
      resultSchema: externalApiEventsSubscribeResultSchema,
      async handle(rawParams, context): Promise<ExternalApiEventsSubscribeResult> {
        const params = rawParams as z.infer<typeof externalApiSubscriptionParamsSchema>;
        const eventSink = context.eventSink;
        if (!eventSink) {
          throw new ExternalApiRequestError(
            EXTERNAL_API_ERROR_CODES.capabilityUnavailable,
            "Transport does not support server-pushed event frames",
            {
              method: EXTERNAL_API_METHODS.eventsSubscribe,
              requiredCapability: EXTERNAL_API_CAPABILITIES.eventsSubscribe,
            },
          );
        }
        const { observer, readEvents } = await openEventSource(context, params);
        try {
          return subscriptions.subscribe({
            connectionId: context.connection.connectionId,
            params,
            sink: eventSink,
            observer,
            readEvents,
          });
        } catch (error) {
          await observer?.dispose();
          throw error;
        }
      },
    },

    [EXTERNAL_API_METHODS.eventsUnsubscribe]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.eventsSubscribe,
      paramsSchema: externalApiEventsUnsubscribeParamsSchema,
      resultSchema: externalApiEventsUnsubscribeResultSchema,
      handle(rawParams, context): ExternalApiEventsUnsubscribeResult {
        const params = rawParams as ExternalApiEventsUnsubscribeParams;
        const closed = subscriptions.unsubscribe({
          connectionId: context.connection.connectionId,
          subscriptionId: params.subscriptionId,
        });
        return { subscriptionId: params.subscriptionId, closed };
      },
    },

    [EXTERNAL_API_METHODS.inputSend]: {
      get available() { return canWrite(); },
      requiredCapability: EXTERNAL_API_CAPABILITIES.inputWrite,
      paramsSchema: externalApiInputSendParamsSchema,
      resultSchema: externalApiInputSendResultSchema,
      async handle(rawParams, context): Promise<ExternalApiInputSendResult> {
        const { workspace, sessionId, inputId, text, requestedDelivery } = rawParams as ExternalApiInputSendParams;
        const ack = await submit(context, resolveTarget(workspace), {
          commandId: inputId ?? createCommandId(), sessionId, type: "sendText",
          payload: { text, ...(requestedDelivery !== undefined ? { requestedDelivery } : {}) },
        });
        return { sessionId, inputId: ack.commandId, ...mapAckExtra(ack) };
      },
    },

    [serverMethods.queueRead]: {
      get available() { return canObserve(); },
      requiredCapability: serverCaps.queueRead,
      paramsSchema: externalApiOwnerReadParamsSchema,
      resultSchema: externalApiQueueResultSchema,
      handle(raw, context) {
        return withOwnerSnapshot(raw as OwnerReadParams, context, ({ sessionId, revision, queue }) => ({
          sessionId, revision, autoDrain: queue.autoDrain, pauseReason: queue.pauseReason,
          items: queue.items.map(({ queueItemId, kind, text, dispatch, editLock }) => ({
            queueItemId, kind, text, state: dispatch.state, locked: Boolean(editLock),
          })),
        }));
      },
    },
    [serverMethods.queueEdit]: queueCommand("editQueueItem", externalApiQueueEditParamsSchema),
    [serverMethods.queueReorder]: queueCommand("reorderQueueItem", externalApiQueueReorderParamsSchema),
    [serverMethods.queueDelete]: queueCommand("deleteQueueItem", externalApiQueueItemParamsSchema),
    [serverMethods.queueSendNow]: queueCommand("sendQueuedNow", externalApiQueueItemParamsSchema),
    [serverMethods.queueSetAutoDrain]: queueCommand("setAutoDrain", externalApiQueueAutoDrainParamsSchema),
    [serverMethods.interactionsRead]: {
      get available() { return canObserve(); },
      requiredCapability: serverCaps.interactionsRead,
      paramsSchema: externalApiOwnerReadParamsSchema,
      resultSchema: externalApiInteractionsResultSchema,
      handle(raw, context) {
        return withOwnerSnapshot(raw as OwnerReadParams, context, (snapshot) => ({
          sessionId: snapshot.sessionId, interactions: publicInteractions(snapshot),
        }));
      },
    },
    [serverMethods.interactionsRespond]: respond("userInput"),
    [EXTERNAL_API_METHODS.approvalsRespond]: respond("permission"),
  };
}
