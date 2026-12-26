import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import {
  EXTERNAL_API_CAPABILITIES,
  EXTERNAL_API_ERROR_CODES,
  EXTERNAL_API_METHODS,
  ZCODE_VERSION,
  externalApiApprovalsRespondParamsSchema,
  externalApiApprovalsRespondResultSchema,
  externalApiEventsReadParamsSchema,
  externalApiEventsReadResultSchema,
  externalApiEventsSubscribeParamsSchema,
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
  type ExternalApiEvent,
  type ExternalApiEventsReadParams,
  type ExternalApiEventsReadResult,
  type ExternalApiEventsSubscribeParams,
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
  type ZCodeSessionEvent,
  type ZCodeSessionInfo,
  type ZCodeSessionStateSnapshot,
} from "@zcode/shared";
import type { CommandAck, CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import type { IZCodeAgentService } from "@zcode/services";
import { ExternalApiRequestError } from "./errors.js";
import {
  createExternalApiSubscriptionManager,
  type ExternalApiSubscriptionManager,
} from "./subscriptions.js";
import type { ExternalApiHandlerContext, ExternalApiHandlers } from "./types.js";

/** 外部 API 只依赖既有服务能力，不复制会话/权限/队列实现。 */
export type ExternalApiServicePort = Pick<
  IZCodeAgentService,
  "listSessions" | "readSession" | "readSessionEvents" | "sendConversationCommandV4"
>;

export interface CreateExternalApiServiceHandlersOptions {
  service: ExternalApiServicePort;
  /** 缺省不限制（仅用于嵌入/测试）；独立入口默认传入当前服务器允许的 workspace。 */
  allowedWorkspaces?: readonly string[];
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

function normalizeWorkspacePath(value: string): string {
  const normalized = resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function assertWorkspaceAllowed(
  workspace: ExternalApiWorkspaceTarget,
  allowedWorkspaces: ReadonlySet<string>,
): void {
  if (allowedWorkspaces.size === 0) return;
  if (!allowedWorkspaces.has(normalizeWorkspacePath(workspace.workspacePath))) {
    throw ExternalApiRequestError.workspaceForbidden(workspace.workspacePath);
  }
}

function toServiceWorkspaceTarget(workspace: ExternalApiWorkspaceTarget) {
  return {
    workspacePath: workspace.workspacePath,
    ...(workspace.workspaceIdentity !== undefined
      ? { workspaceIdentity: workspace.workspaceIdentity }
      : {}),
    ...(workspace.remoteSessionId !== undefined
      ? { remoteSessionId: workspace.remoteSessionId }
      : {}),
  };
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
    options: permission.options.map((option) => ({
      optionId: option.optionId,
      kind: option.kind,
      name: option.name,
      ...(option.description !== undefined ? { description: option.description } : {}),
    })),
  };
}

function mapSnapshotToReadResult(snapshot: ZCodeSessionStateSnapshot): ExternalApiSessionsReadResult {
  return {
    session: mapSessionSummary(snapshot.session),
    projection: {
      status: snapshot.projection.status,
      mode: snapshot.projection.mode,
      turnCount: snapshot.projection.turnCount,
      totalTokenCount: snapshot.projection.totalTokenCount,
      contextUsed: snapshot.projection.contextUsed,
      contextWindow: snapshot.projection.contextWindow,
      pendingApprovals: snapshot.projection.pendingPermissions.map(mapPendingApproval),
    },
  };
}

function mapEvent(event: ZCodeSessionEvent): ExternalApiEvent {
  return {
    eventId: event.eventId,
    sessionId: event.sessionId,
    seq: event.seq,
    type: event.type,
    timestamp: event.timestamp,
    ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
    ...(event.payload !== undefined ? { payload: event.payload } : {}),
  };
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

function externalClientId(context: ExternalApiHandlerContext): string {
  return `external:${context.connection.clientId}`;
}

export function createExternalApiServiceHandlers(
  options: CreateExternalApiServiceHandlersOptions,
): ExternalApiHandlers {
  const { service } = options;
  const serverVersion = options.serverVersion ?? ZCODE_VERSION;
  const now = options.now ?? Date.now;
  const createCommandId = options.createCommandId ?? (() => createUuidV7(now()));
  const subscriptions = options.subscriptions ?? createExternalApiSubscriptionManager();
  const allowedWorkspaces = new Set(
    (options.allowedWorkspaces ?? []).map(normalizeWorkspacePath).filter((path) => path.length > 0),
  );

  return {
    [EXTERNAL_API_METHODS.serverInfo]: {
      paramsSchema: externalApiServerInfoParamsSchema,
      resultSchema: externalApiServerInfoResultSchema,
      handle(_params, context) {
        const result: ExternalApiServerInfoResult = {
          serverVersion,
          protocolVersion: context.connection.protocolVersion,
          connectionId: context.connection.connectionId,
          capabilities: [...context.connection.capabilities],
          enabledCapabilities: [...context.connection.enabledCapabilities],
        };
        return result;
      },
    },

    [EXTERNAL_API_METHODS.sessionsList]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsRead,
      paramsSchema: externalApiSessionsListParamsSchema,
      resultSchema: externalApiSessionsListResultSchema,
      async handle(rawParams): Promise<ExternalApiSessionsListResult> {
        const params = rawParams as ExternalApiSessionsListParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const sessions = await service.listSessions({
          ...toServiceWorkspaceTarget(params.workspace),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.sessionIds !== undefined ? { sessionIds: params.sessionIds } : {}),
        });
        return { sessions: sessions.map(mapSessionSummary) };
      },
    },

    [EXTERNAL_API_METHODS.sessionsRead]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsRead,
      paramsSchema: externalApiSessionsReadParamsSchema,
      resultSchema: externalApiSessionsReadResultSchema,
      async handle(rawParams): Promise<ExternalApiSessionsReadResult> {
        const params = rawParams as ExternalApiSessionsReadParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const snapshot = await service.readSession({
          ...toServiceWorkspaceTarget(params.workspace),
          sessionId: params.sessionId,
          ...(params.messageLimit !== undefined ? { messageLimit: params.messageLimit } : {}),
        });
        return mapSnapshotToReadResult(snapshot);
      },
    },

    [EXTERNAL_API_METHODS.sessionsCreate]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsCreateParamsSchema,
      resultSchema: externalApiSessionsCreateResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsCreateResult> {
        const params = rawParams as ExternalApiSessionsCreateParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const commandId = params.commandId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context),
          // createSession 信封固定 sessionId=null；目标会话 id 在 payload 内由 CLI/Host 分配或校验。
          sessionId: null,
          type: "createSession",
          payload: {
            // v4 createSession 的 workspaceId 复用 Workspace Identity 规则：identity 优先，本地路径 fallback。
            workspaceId:
              params.workspace.workspaceIdentity?.trim() || params.workspace.workspacePath,
            ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
            ...(params.firstInput !== undefined
              ? { firstInput: { text: params.firstInput.text } }
              : {}),
          },
          issuedAt: now(),
        };
        const ack = await service.sendConversationCommandV4({
          ...toServiceWorkspaceTarget(params.workspace),
          envelope,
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
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsStopParamsSchema,
      resultSchema: externalApiSessionsStopResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsStopResult> {
        const params = rawParams as ExternalApiSessionsStopParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const commandId = params.commandId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context),
          sessionId: params.sessionId,
          type: "stop",
          payload: {
            ...(params.expectedForegroundExecutionId !== undefined
              ? { expectedForegroundExecutionId: params.expectedForegroundExecutionId }
              : {}),
          },
          issuedAt: now(),
        };
        const ack = await service.sendConversationCommandV4({
          ...toServiceWorkspaceTarget(params.workspace),
          envelope,
        });
        return {
          sessionId: params.sessionId,
          ...mapAckExtra(ack),
        };
      },
    },

    [EXTERNAL_API_METHODS.sessionsCompact]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite,
      paramsSchema: externalApiSessionsCompactParamsSchema,
      resultSchema: externalApiSessionsCompactResultSchema,
      async handle(rawParams, context): Promise<ExternalApiSessionsCompactResult> {
        const params = rawParams as ExternalApiSessionsCompactParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const commandId = params.commandId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context),
          sessionId: params.sessionId,
          type: "compact",
          // 不暴露模型/配置面：省略 modelSelection，由 CLI 在接收边界固定当前 Session Selection。
          payload: {},
          issuedAt: now(),
        };
        const ack = await service.sendConversationCommandV4({
          ...toServiceWorkspaceTarget(params.workspace),
          envelope,
        });
        return {
          sessionId: params.sessionId,
          ...mapAckExtra(ack),
        };
      },
    },

    [EXTERNAL_API_METHODS.eventsRead]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.eventsRead,
      paramsSchema: externalApiEventsReadParamsSchema,
      resultSchema: externalApiEventsReadResultSchema,
      async handle(rawParams): Promise<ExternalApiEventsReadResult> {
        const params = rawParams as ExternalApiEventsReadParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const events = await service.readSessionEvents({
          ...toServiceWorkspaceTarget(params.workspace),
          sessionId: params.sessionId,
          ...(params.afterSeq !== undefined ? { afterSeq: params.afterSeq } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
        return { events: events.map(mapEvent) };
      },
    },

    [EXTERNAL_API_METHODS.eventsSubscribe]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.eventsSubscribe,
      paramsSchema: externalApiEventsSubscribeParamsSchema,
      resultSchema: externalApiEventsSubscribeResultSchema,
      handle(rawParams, context): ExternalApiEventsSubscribeResult {
        const params = rawParams as ExternalApiEventsSubscribeParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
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
        const workspaceTarget = toServiceWorkspaceTarget(params.workspace);
        // 订阅复用 events/read 同一事件源（readSessionEvents），不复制会话/事件状态。
        return subscriptions.subscribe({
          connectionId: context.connection.connectionId,
          params,
          sink: eventSink,
          readEvents: async (request) => {
            const events = await service.readSessionEvents({
              ...workspaceTarget,
              sessionId: params.sessionId,
              afterSeq: request.afterSeq,
              limit: request.limit,
            });
            return events.map(mapEvent);
          },
        });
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
      requiredCapability: EXTERNAL_API_CAPABILITIES.inputWrite,
      paramsSchema: externalApiInputSendParamsSchema,
      resultSchema: externalApiInputSendResultSchema,
      async handle(rawParams, context): Promise<ExternalApiInputSendResult> {
        const params = rawParams as ExternalApiInputSendParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const commandId = params.inputId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context),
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
        const ack = await service.sendConversationCommandV4({
          ...toServiceWorkspaceTarget(params.workspace),
          envelope,
        });
        return {
          sessionId: params.sessionId,
          inputId: ack.commandId || commandId,
          ...mapAckExtra(ack),
        };
      },
    },

    [EXTERNAL_API_METHODS.approvalsRespond]: {
      requiredCapability: EXTERNAL_API_CAPABILITIES.approvalsRespond,
      paramsSchema: externalApiApprovalsRespondParamsSchema,
      resultSchema: externalApiApprovalsRespondResultSchema,
      async handle(rawParams, context): Promise<ExternalApiApprovalsRespondResult> {
        const params = rawParams as ExternalApiApprovalsRespondParams;
        assertWorkspaceAllowed(params.workspace, allowedWorkspaces);
        const commandId = params.commandId ?? createCommandId();
        const envelope: CommandEnvelope = {
          commandId,
          clientId: externalClientId(context),
          sessionId: params.sessionId,
          type: "resolveInteraction",
          payload: {
            interactionId: params.interactionId,
            answer: {
              ...(params.answer.optionId !== undefined
                ? { optionId: params.answer.optionId }
                : {}),
              ...(params.answer.freeText !== undefined
                ? { freeText: params.answer.freeText }
                : {}),
              ...(params.answer.action !== undefined ? { action: params.answer.action } : {}),
              ...(params.answer.content !== undefined ? { content: params.answer.content } : {}),
            },
          },
          issuedAt: now(),
        };
        const ack = await service.sendConversationCommandV4({
          ...toServiceWorkspaceTarget(params.workspace),
          envelope,
        });
        return {
          sessionId: params.sessionId,
          interactionId: params.interactionId,
          ...mapAckExtra(ack),
        };
      },
    },
  };
}
