import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import {
  EXTERNAL_API_CAPABILITIES,
  EXTERNAL_API_ERROR_CODES,
  EXTERNAL_API_METHODS,
  externalApiApprovalsRespondParamsSchema,
  externalApiApprovalsRespondResultSchema,
  externalApiEventsReadResultSchema,
  externalApiEventsSubscribeResultSchema,
  externalApiEventsUnsubscribeParamsSchema,
  externalApiEventsUnsubscribeResultSchema,
  externalApiInputSendParamsSchema,
  externalApiInputSendResultSchema,
  externalApiServerInfoParamsSchema,
  externalApiServerInfoResultSchema,
  externalApiSessionsCompactParamsSchema,
  externalApiSessionsCompactResultSchema,
  externalApiSessionsCreateParamsSchema,
  externalApiSessionsCreateResultSchema,
  externalApiSessionsListParamsSchema,
  externalApiSessionsListResultSchema,
  externalApiSessionsReadParamsSchema,
  externalApiSessionsReadResultSchema,
  externalApiSessionsStopParamsSchema,
  externalApiSessionsStopResultSchema,
  type ExternalApiApprovalsRespondParams,
  type ExternalApiApprovalsRespondResult,
  type ExternalApiEventsReadParams,
  type ExternalApiEventsReadResult,
  type ExternalApiEventsSubscribeResult,
  type ExternalApiEventsUnsubscribeParams,
  type ExternalApiEventsUnsubscribeResult,
  type ExternalApiInputSendParams,
  type ExternalApiInputSendResult,
  type ExternalApiPendingApproval,
  type ExternalApiServerInfoResult,
  type ExternalApiSessionSummary,
  type ExternalApiSessionsCompactParams,
  type ExternalApiSessionsCompactResult,
  type ExternalApiSessionsCreateParams,
  type ExternalApiSessionsCreateResult,
  type ExternalApiSessionsListParams,
  type ExternalApiSessionsListResult,
  type ExternalApiSessionsReadParams,
  type ExternalApiSessionsReadResult,
  type ExternalApiSessionsStopParams,
  type ExternalApiSessionsStopResult,
  type ExternalApiWorkspaceTarget,
  type ZCodePendingPermission,
  type ZCodeSessionInfo,
  type ZCodeSessionStateSnapshot,
} from "@zcode/shared";
import {
  COMMAND_QUERY_UNAVAILABLE_REASON,
  MAX_PERMISSION_FEEDBACK_CHARS,
  commandAckSchema,
  commandsQueryResultSchema,
  parseCommandEnvelope,
  permissionGrantMode,
  type PendingInteraction,
  type CommandAck,
  type CommandEnvelope,
  type CommandPayloadMap,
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
    } else if (workspaceIdentity === undefined || workspaceIdentity === workspacePath) {
      const bound = local.get(normalizeWorkspacePath(workspacePath));
      if (bound) return { ...bound };
    }
    throw ExternalApiRequestError.workspaceForbidden(workspacePath);
  };
}

type OwnerReadParams = z.infer<typeof externalApiOwnerReadParamsSchema>;
type OwnerObservation = Awaited<ReturnType<typeof openExternalApiObservation>>;
type OwnerSnapshot = NonNullable<OwnerObservation["initial"]>;
type Interaction = z.infer<typeof externalApiInteractionsResultSchema>["interactions"][number];

function publicOptions<T extends { optionId: string }>(items: readonly T[]): T[] {
  // 投影和校验共用同一白名单。重复 ID 无法证明实际选中了哪条，不能按第一个猜。
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { optionId } of items) {
    if (seen.has(optionId)) ambiguous.add(optionId);
    seen.add(optionId);
  }
  return items.filter(({ optionId }) => optionId.length > 0 && optionId.length <= 256 &&
    optionId === optionId.trim() && !ambiguous.has(optionId) && !permissionGrantMode(optionId));
}

function projectInteraction({ interactionId, payload }: PendingInteraction): Interaction | undefined {
  // 只展示外部应答面能消费的字段，不透出凭据输入、原始工具参数或权限模式升级选项。
  if (payload.kind === "permission") {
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

function validateAnswer(snapshot: OwnerSnapshot, kind: Interaction["kind"], params: ExternalApiApprovalsRespondParams) {
  const matches = snapshot.pendingInteractions.filter((item) => item.interactionId === params.interactionId);
  const current = matches.length === 1 ? matches[0] : undefined;
  const interaction = current && projectInteraction(current);
  const { freeText, action, content } = params.answer;
  let { optionId } = params.answer;
  if (kind === "permission" && current?.payload.kind === "permission") {
    // sessions/read 的旧 ID 与 V4 product-projection 的 ID 不同。只认 owner 实际给出的
    // 精确二元组；allowSession 同属 allowAlways 种类，却不能冒充项目授权。
    const canonical = optionId === "allow_once" ? "allowOnce" : optionId === "allow_project" ? "allowAlways" : undefined;
    if (canonical) {
      // 同时出现旧 ID 和新 ID 时不能擅自把用户选择指向另一个决定；同名异义也拒绝。
      const matches = current.payload.options.filter((option) =>
        option.optionId === canonical || option.optionId === optionId);
      const [match] = matches;
      if (matches.length !== 1 || !match || match.kind !== canonical) {
        throw ExternalApiRequestError.invalidRequest("Ambiguous or unavailable permission option");
      }
      optionId = match.optionId;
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
      pendingApprovals: snapshot.projection.pendingPermissions
        .filter(({ toolName }) => toolName !== "AskUserQuestion" && toolName !== "ExitPlanMode" && toolName !== "McpElicitation")
        .map(mapPendingApproval)
        .filter((approval) => approval.options.length > 0),
    },
  };
}

function commandUnknown(envelope: CommandEnvelope): ExternalApiRequestError {
  return new ExternalApiRequestError(
    "command_outcome_unknown",
    "Command outcome is unknown; confirm the original command before retrying",
    { sessionId: envelope.sessionId, commandId: envelope.commandId },
  );
}

function mapAckExtra(ack: CommandAck): {
  status: CommandAck["status"];
  reasonCode?: string;
  message?: string;
} {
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
  const hasList = authorized && typeof service.listSessions === "function";
  const scoped = typeof createScope === "function" && hasList;
  const canWrite = scoped && typeof service.sendConversationCommandV4 === "function";
  const canObserve = scoped && typeof service.subscribeConversationV4 === "function" &&
    typeof service.unsubscribeConversationV4 === "function" && typeof service.setConnectionFlowStateV4 === "function" &&
    typeof service.onDynamicConversationFrame === "function" && typeof service.onDynamicSessionLifecycle === "function" &&
    typeof service.onAgentRuntimeLifecycle === "function";
  const canReadSession = hasList && typeof service.readSession === "function" && (!createScope || canObserve);
  const canResume = canObserve && canReadSession && typeof service.getWorkspaceRuntimeIdentity === "function";
  const canReadEvents = authorized && typeof service.readSessionEvents === "function" && (!createScope || canResume);

  function requireScope() {
    if (!createScope) throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.capabilityUnavailable, "No terminal scope");
    return createScope;
  }

  // 唯一命令出口。未绑定的基础服务不能作为降级写路径，已提交命令也绝不因断流重发。
  async function submit(
    context: ExternalApiHandlerContext,
    workspace: ExternalApiWorkspaceTarget,
    envelope: CommandEnvelope,
    observer?: OwnerObservation,
  ): Promise<CommandAck> {
    const parsed = parseCommandEnvelope(envelope);
    if (!parsed.ok || !envelope.commandId.trim() || envelope.clientId !== externalClientId(context.connection)) {
      throw ExternalApiRequestError.invalidRequest("Invalid external command");
    }
    const create = envelope.type === "createSession" ? parsed.envelope.payload as CommandPayloadMap["createSession"] : undefined;
    // firstInput 与创建一起送达命令面，不能绕过服务端裁剪或连接未协商的 input.write。
    if (create?.firstInput && !context.connection.enabledCapabilities.includes(serverCaps.inputWrite)) {
      throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.capabilityUnavailable, "First input requires input.write", {
        method: serverMethods.sessionsCreate, requiredCapability: serverCaps.inputWrite,
      });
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
        ack = commandAckSchema.parse(await port.sendConversationCommandV4({ ...workspace, envelope: parsed.envelope }));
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
      const result = ack.result;
      const success = ack.status === "accepted" || ack.status === "duplicate";
      // 首条输入、普通输入必须确认原键。模式切换才有 resolvedBy，外部应答不可能合法取得该结果。
      if (ack.commandId !== envelope.commandId || !Number.isSafeInteger(ack.revisionAtDecision) ||
          ack.revisionAtDecision < 0 || ack.reasonCode === COMMAND_QUERY_UNAVAILABLE_REASON ||
          (create && success && result?.type !== "createSession") ||
          (result?.type === "createSession" && (!create || !result.sessionId.trim() ||
            (create.sessionId !== undefined && create.sessionId !== result.sessionId) ||
            (success && Boolean(create.firstInput) !== Boolean(result.input)) ||
            (result.input && result.input.inputId !== envelope.commandId))) ||
          (envelope.type === "sendText" && success && result?.type !== "inputAccepted") ||
          (result?.type === "inputAccepted" && (envelope.type !== "sendText" || result.inputId !== envelope.commandId)) ||
          (result?.type === "inputDisposition" && envelope.type !== "sendText") ||
          (result && result.type !== "inputAccepted" && result.type !== "inputDisposition" && result.type !== "createSession")) {
        throw commandUnknown(envelope);
      }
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
    const observer = await openExternalApiObservation(requireScope(), context.connection, target, context.signal, true, liveOnly);
    try {
      observer.assertCurrent();
      if (!observer.initial) throw new ExternalApiRequestError("invalid_response", "Missing owner snapshot");
      return await use(observer.initial, workspace, observer);
    } finally {
      await observer.dispose().catch(() => process.emitWarning("External API owner scope cleanup failed"));
    }
  }

  function queueCommand(type: "editQueueItem" | "reorderQueueItem" | "deleteQueueItem" | "sendQueuedNow" | "setAutoDrain",
    paramsSchema: z.ZodType): ExternalApiHandler {
    return {
      // CAS 来自调用者，命令本身不挂接观察者，也不应隐式要求读取权限。
      available: canWrite,
      requiredCapability: serverCaps.queueWrite,
      paramsSchema, resultSchema: externalApiSessionsCompactResultSchema,
      async handle(raw, context) {
        // 每个方法都有独立 strict schema；只转发已验字段，CAS 不从最新快照偷补。
        const { workspace, sessionId, commandId, baseRevision, ...payload } = raw as OwnerReadParams & {
          commandId: string; baseRevision?: number;
        };
        const ack = await submit(context, resolveTarget(workspace), {
          type, commandId, sessionId, clientId: externalClientId(context.connection), issuedAt: now(), payload,
          ...(baseRevision !== undefined ? { baseRevision } : {}),
        });
        return { sessionId, ...mapAckExtra(ack) };
      },
    };
  }

  function respond(kind: Interaction["kind"]): ExternalApiHandler {
    const approval = kind === "permission";
    return {
      available: canWrite && canReadSession && canObserve,
      requiredCapability: approval ? serverCaps.approvalsRespond : serverCaps.interactionsRespond,
      paramsSchema: approval ? externalApiApprovalsRespondParamsSchema : externalApiInteractionRespondParamsSchema,
      resultSchema: externalApiApprovalsRespondResultSchema,
      async handle(raw, context): Promise<ExternalApiApprovalsRespondResult> {
        const params = raw as ExternalApiApprovalsRespondParams;
        const { sessionId, interactionId } = params;
        return withOwnerSnapshot(params, context, async (snapshot, workspace, observer) => {
          const answer = validateAnswer(snapshot, kind, params);
          const ack = await submit(context, workspace, {
            commandId: params.commandId ?? createCommandId(), clientId: externalClientId(context.connection),
            sessionId, type: "resolveInteraction", payload: { interactionId, answer }, issuedAt: now(),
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
    if (params.eventEpoch !== undefined && (!createScope || !context.connection.enabledCapabilities.includes(serverCaps.sessionsResume))) {
      throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.capabilityUnavailable, "Event epoch requires sessions.resume", {
        requiredCapability: serverCaps.sessionsResume,
      });
    }
    const observer = createScope
      ? await openExternalApiObservation(createScope, context.connection, target, context.signal)
      : undefined;
    try {
      const boundary = observer ? (await readExternalApiWatermark(observer, target, params)).boundary : undefined;
      return {
        observer,
        readEvents: (request: Pick<ExternalApiEventsReadParams, "afterSeq" | "limit">) =>
          readExternalApiEventPage(observer?.service ?? service, target, request, boundary),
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
      handle(_params, context) {
        const result: ExternalApiServerInfoResult = {
          serverVersion: context.connection.serverVersion,
          protocolVersion: context.connection.protocolVersion,
          connectionId: context.connection.connectionId,
          capabilities: [...context.connection.capabilities],
          enabledCapabilities: [...context.connection.enabledCapabilities],
        };
        return result;
      },
    },

    [EXTERNAL_API_METHODS.sessionsList]: {
      available: canReadSession,
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsRead,
      paramsSchema: externalApiSessionsListParamsSchema,
      resultSchema: externalApiSessionsListResultSchema,
      async handle(rawParams): Promise<ExternalApiSessionsListResult> {
        const params = rawParams as ExternalApiSessionsListParams;
        const workspace = resolveTarget(params.workspace);
        if (params.sessionIds?.length === 0) return { sessions: [] };
        const sessions = await service.listSessions({
          ...workspace,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.sessionIds !== undefined ? { sessionIds: params.sessionIds } : {}),
        });
        return { sessions: sessions.map((session) => {
          assertSessionTarget(workspace, session);
          return mapSessionSummary(session);
        }) };
      },
    },

    [EXTERNAL_API_METHODS.sessionsRead]: {
      available: canReadSession,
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
          const snapshot = observer ? await observer.wait(request) : await request;
          observer?.assertCurrent();
          return mapSnapshotToReadResult(snapshot, workspace, params.sessionId);
        } finally {
          await observer?.dispose();
        }
      },
    },

    [serverMethods.sessionsResume]: {
      requiredCapability: serverCaps.sessionsResume,
      available: canResume,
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
      available: canWrite,
      paramsSchema: externalApiRenameParamsSchema,
      resultSchema: externalApiSessionsCompactResultSchema,
      async handle(raw, context) {
        const params = raw as ExternalApiRenameParams;
        const ack = await submit(context, resolveTarget(params.workspace), {
          commandId: params.commandId,
          clientId: externalClientId(context.connection),
          sessionId: params.sessionId,
          type: "renameSession",
          payload: { title: params.title },
          issuedAt: now(),
        });
        return { sessionId: params.sessionId, ...mapAckExtra(ack) };
      },
    },

    [serverMethods.commandsRead]: {
      requiredCapability: serverCaps.commandsRead,
      available: scoped && typeof service.queryConversationCommandsV4 === "function",
      paramsSchema: externalApiCommandReadParamsSchema,
      resultSchema: externalApiCommandReadResultSchema,
      async handle(raw, context) {
        const { sessionId, commandId, workspace } = raw as ExternalApiCommandReadParams;
        const target = resolveTarget(workspace);
        const scope = await openExternalApiScope(requireScope(), context.connection, context.signal,
          sessionId === null ? undefined : { ...target, sessionId });
        try {
          const response = commandsQueryResultSchema.safeParse(await waitForExternalResult(
            scope.service.queryConversationCommandsV4({ ...target, commands: [{ sessionId, commandId }] }), context.signal,
          ));
          const item = response.success && response.data.results.length === 1 ? response.data.results[0] : undefined;
          if (item?.key.sessionId !== sessionId || item.key.commandId !== commandId ||
              item.result === "unknown" || item.result.commandId !== commandId ||
              item.result.reasonCode === COMMAND_QUERY_UNAVAILABLE_REASON ||
              !Number.isSafeInteger(item.result.revisionAtDecision) || item.result.revisionAtDecision < 0 ||
              (sessionId === null && (item.result.status === "accepted" || item.result.status === "duplicate") &&
                item.result.result?.type !== "createSession") ||
              (item.result.result?.type === "createSession" && (sessionId !== null || !item.result.result.sessionId.trim() ||
                (item.result.result.input && item.result.result.input.inputId !== commandId))) ||
              (item.result.result?.type === "inputAccepted" && item.result.result.inputId !== commandId)) {
            return { commandId, status: "unknown" };
          }
          const { result, status, reasonCode } = item.result;
          return {
            commandId, status, reasonCode,
            ...(result?.type === "createSession" ? { sessionId: result.sessionId, inputId: result.input?.inputId } : {}),
            ...(result?.type === "inputAccepted" ? { inputId: result.inputId } : {}),
          };
        } finally {
          await scope.dispose();
        }
      },
    },

    [EXTERNAL_API_METHODS.sessionsCreate]: {
      available: canWrite,
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsCreateParamsSchema,
      resultSchema: externalApiSessionsCreateResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsCreateResult> {
        const params = rawParams as ExternalApiSessionsCreateParams;
        const workspace = resolveTarget(params.workspace);
        const commandId = params.commandId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context.connection),
          // createSession 信封固定 sessionId=null；目标会话 id 在 payload 内由 CLI/Host 分配或校验。
          sessionId: null,
          type: "createSession",
          payload: {
            // v4 createSession 的 workspaceId 复用 Workspace Identity 规则：identity 优先，本地路径 fallback。
            workspaceId: workspace.workspaceIdentity?.trim() || workspace.workspacePath,
            ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
            ...(params.firstInput !== undefined
              ? { firstInput: { text: params.firstInput.text } }
              : {}),
          },
          issuedAt: now(),
        };
        const ack = await submit(context, workspace, envelope);
        const created = ack.result?.type === "createSession" ? ack.result : undefined;
        return {
          ...(created?.sessionId !== undefined ? { sessionId: created.sessionId } : {}),
          ...(created?.input?.inputId !== undefined ? { inputId: created.input.inputId } : {}),
          ...mapAckExtra(ack),
        };
      },
    },

    [EXTERNAL_API_METHODS.sessionsStop]: {
      available: canWrite,
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsStopParamsSchema,
      resultSchema: externalApiSessionsStopResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsStopResult> {
        const params = rawParams as ExternalApiSessionsStopParams;
        const workspace = resolveTarget(params.workspace);
        const commandId = params.commandId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context.connection),
          sessionId: params.sessionId,
          type: "stop",
          payload: {
            ...(params.expectedForegroundExecutionId !== undefined
              ? { expectedForegroundExecutionId: params.expectedForegroundExecutionId }
              : {}),
          },
          issuedAt: now(),
        };
        const ack = await submit(context, workspace, envelope);
        return {
          sessionId: params.sessionId,
          ...mapAckExtra(ack),
        };
      },
    },

    [EXTERNAL_API_METHODS.sessionsCompact]: {
      available: canWrite,
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsCompactParamsSchema,
      resultSchema: externalApiSessionsCompactResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsCompactResult> {
        const params = rawParams as ExternalApiSessionsCompactParams;
        const workspace = resolveTarget(params.workspace);
        const commandId = params.commandId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context.connection),
          sessionId: params.sessionId,
          type: "compact",
          // 不暴露模型/配置面：省略 modelSelection，由 CLI 在接收边界固定当前 Session Selection。
          payload: {},
          issuedAt: now(),
        };
        const ack = await submit(context, workspace, envelope);
        return {
          sessionId: params.sessionId,
          ...mapAckExtra(ack),
        };
      },
    },

    [EXTERNAL_API_METHODS.eventsRead]: {
      available: canReadEvents,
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
        return canReadEvents && !subscriptions.disposed && typeof subscriptions.subscribe === "function" &&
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
      available: canWrite,
      requiredCapability: EXTERNAL_API_CAPABILITIES.inputWrite,
      paramsSchema: externalApiInputSendParamsSchema,
      resultSchema: externalApiInputSendResultSchema,
      async handle(rawParams, context): Promise<ExternalApiInputSendResult> {
        const params = rawParams as ExternalApiInputSendParams;
        const workspace = resolveTarget(params.workspace);
        const commandId = params.inputId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context.connection),
          sessionId: params.sessionId,
          type: "sendText",
          payload: {
            text: params.text,
            ...(params.requestedDelivery !== undefined
              ? { requestedDelivery: params.requestedDelivery }
              : {}),
          },
          issuedAt: now(),
        };
        const ack = await submit(context, workspace, envelope);
        return {
          sessionId: params.sessionId,
          inputId: ack.commandId || commandId,
          ...mapAckExtra(ack),
        };
      },
    },

    [serverMethods.queueRead]: {
      available: canObserve,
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
      available: canObserve,
      requiredCapability: serverCaps.interactionsRead,
      paramsSchema: externalApiOwnerReadParamsSchema,
      resultSchema: externalApiInteractionsResultSchema,
      handle(raw, context) {
        return withOwnerSnapshot(raw as OwnerReadParams, context, ({ sessionId, pendingInteractions }) => ({
          sessionId, interactions: pendingInteractions.map(projectInteraction).filter((item) => item !== undefined),
        }));
      },
    },
    [serverMethods.interactionsRespond]: respond("userInput"),
    [EXTERNAL_API_METHODS.approvalsRespond]: respond("permission"),
  };
}
