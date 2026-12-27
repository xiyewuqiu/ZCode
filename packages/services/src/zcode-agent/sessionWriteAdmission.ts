import { resolveWorkspaceKey, sameWorkspaceRoutePath } from "@zcode/shared";
import {
  COMMAND_QUERY_UNAVAILABLE_REASON,
  opaqueProtocolIdSchema,
  type CommandAck,
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationCommandParams,
  ZCodeAgentCreateSessionParams,
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import { consumeSessionAdmission, type SessionCreationAdmission } from "./sessionCreationAdmission.js";
import type { PendingSessionChildBinding } from "./sessionChildBinding.js";
import { isCommandDeliveryUnknown } from "./zcodeProtocolClient.js";

// 此门面只固定投递对象和核对回执。Source / resident 保留原写权，CLI CommandInbox 独占执行准入。
export type SessionDerivation = "forkAssistant" | "createSelectionSideSession";

export function sessionDerivation({ type, payload }: CommandEnvelope): SessionDerivation | undefined {
  if (type === "forkAssistant" || type === "createSelectionSideSession") return type;
  // 修复原因（2026-12-27）：编辑改发侧聊的信封仍是 edit，不能按正文或继承属性推断一次性绑定权。
  if (type === "editUserQuery" && typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
      "replacementKind" in payload && Object.hasOwn(payload, "replacementKind") &&
      payload.replacementKind === "createSelectionSideSession") return "createSelectionSideSession";
  return undefined;
}

// 修复原因（2026-12-27）：远端句柄是原键，不得 trim 成其他连接或回退为本地。只有缺省才是本地。
export function isSessionWriteWorkspace(target: ZCodeAgentWorkspaceTarget): boolean {
  return typeof target.workspacePath === "string" && !!target.workspacePath.trim() &&
    (target.workspaceIdentity === undefined || typeof target.workspaceIdentity === "string") &&
    (target.remoteSessionId === undefined || opaqueProtocolIdSchema.safeParse(target.remoteSessionId).success);
}

export function sameSessionWriteRoute(left: ZCodeAgentWorkspaceTarget, right: ZCodeAgentWorkspaceTarget): boolean {
  return isSessionWriteWorkspace(left) && isSessionWriteWorkspace(right) && left.remoteSessionId === right.remoteSessionId &&
    resolveWorkspaceKey(left) === resolveWorkspaceKey(right) && sameWorkspaceRoutePath(left.workspacePath, right.workspacePath);
}

export function assertSessionWriteTarget(target: ZCodeAgentSessionTarget): void {
  if (!isSessionWriteWorkspace(target) || !opaqueProtocolIdSchema.safeParse(target.sessionId).success) {
    throw new Error("fault.command.sessionMismatch");
  }
}

/** 在任何异步准备之前固定路由、原始幂等键及决定派生的字段；不重写原命令类型或 CAS。 */
export function prepareSessionWrite(input: ZCodeAgentConversationCommandParams): ZCodeAgentConversationCommandParams {
  const envelope = { ...input.envelope };
  delete envelope.residentChildBindingId;
  const params = { ...input, envelope };
  if (envelope.workspace !== undefined) envelope.workspace = { ...envelope.workspace };
  const { workspace, payload, commandId, clientId, sessionId } = envelope;
  if (!opaqueProtocolIdSchema.safeParse(commandId).success || !opaqueProtocolIdSchema.safeParse(clientId).success) {
    throw new Error("fault.command.commandMismatch");
  }
  if (!isSessionWriteWorkspace(params) ||
      (workspace && (!sameSessionWriteRoute(workspace, params) ||
        (workspace.workspaceKey !== undefined && workspace.workspaceKey !== resolveWorkspaceKey(params))))) {
    throw new Error("fault.command.workspaceMismatch");
  }
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    envelope.payload = { ...payload };
  }
  if (envelope.type === "createSession") {
    const creation = envelope.payload as { workspaceId?: unknown; sessionId?: unknown } | null;
    if (creation?.workspaceId !== resolveWorkspaceKey(params)) throw new Error("fault.command.workspaceMismatch");
    if ((sessionId !== null && sessionId !== creation?.sessionId) ||
        (creation?.sessionId !== undefined && !opaqueProtocolIdSchema.safeParse(creation.sessionId).success)) {
      throw new Error("fault.command.sessionMismatch");
    }
  } else if (!opaqueProtocolIdSchema.safeParse(sessionId).success) {
    throw new Error("fault.command.sessionMismatch");
  }
  return params;
}

export function admitSessionCreation<T>(
  input: ZCodeAgentCreateSessionParams,
  dispatch: (params: ZCodeAgentCreateSessionParams, create?: SessionCreationAdmission) => Promise<T>,
): Promise<T> {
  return consumeSessionAdmission(({ create, child }) => {
    if (child) throw new Error("fault.command.sessionMismatch");
    return dispatch({ ...input }, create);
  });
}

/** 一次性 ALS 只能在原始 Agent 入口消费；外层代理只检查目标，不能抢先取走授权。 */
export function admitSessionCommand(
  input: ZCodeAgentConversationCommandParams,
  dispatch: (
    params: ZCodeAgentConversationCommandParams,
    create?: SessionCreationAdmission,
    child?: PendingSessionChildBinding["bind"],
  ) => Promise<CommandAck>,
): Promise<CommandAck> {
  return consumeSessionAdmission(({ create, child }) => {
    const params = prepareSessionWrite(input);
    if ((create && params.envelope.type !== "createSession") || (child && !sessionDerivation(params.envelope))) {
      throw new Error("fault.command.sessionMismatch");
    }
    return dispatch(params, create, child);
  });
}

/** 只核对真实 ACK，不制造结果，也不凭历史 duplicate 登记或恢复任何路由。 */
export function assertSessionWriteAck(
  envelope: CommandEnvelope,
  ack: CommandAck,
  binding?: Pick<PendingSessionChildBinding, "confirmed" | "childSessionId">,
): CommandAck {
  if (ack.commandId !== envelope.commandId) throw new Error("fault.command.commandMismatch");
  const { result, status } = ack;
  const derivation = sessionDerivation(envelope);
  const childResult = result?.type === "forkAssistant" || result?.type === "createSelectionSideSession";
  const mismatch = () => { throw new Error("fault.sessionChildBinding.ackMismatch"); };
  if (!derivation) {
    if (binding || childResult) mismatch();
    if (envelope.type === "editUserQuery" && result && (result.type !== "editUserQuery" ||
        result.sessionId !== envelope.sessionId || (result.disposition !== "rewind" && result.disposition !== "blocked") ||
        result.replacementKind === "createSelectionSideSession")) mismatch();
    return ack;
  }
  const bound = binding?.childSessionId;
  // 修复原因（2026-12-27）：文件回滚被阻止时 CLI 返回父 edit，而不是一个未绑定的侧聊。
  if (envelope.type === "editUserQuery" && result?.type === "editUserQuery" &&
      result.disposition === "blocked" && result.sessionId === envelope.sessionId && bound === undefined) return ack;
  if (!result && bound === undefined && status !== "accepted") return ack;
  if ((status !== "accepted" && status !== "duplicate") || !childResult || result.type !== derivation ||
      !opaqueProtocolIdSchema.safeParse(result.sessionId).success || result.sessionId === envelope.sessionId ||
      (binding && (status !== "duplicate" || bound !== undefined) &&
        (!binding.confirmed || bound !== result.sessionId))) mismatch();
  return ack;
}

/** Task/Bot 只投一次。只有已进入命令传输且结果未知的文本输入才按原键只读对账。 */
export async function sendSessionCommand(
  agent: IZCodeAgentService,
  input: ZCodeAgentConversationCommandParams,
): Promise<CommandAck> {
  const params = prepareSessionWrite(input);
  const { envelope, workspacePath, workspaceIdentity, remoteSessionId } = params;
  const { sessionId, commandId } = envelope;
  let ack: CommandAck;
  try {
    ack = await agent.sendConversationCommandV4(params);
  } catch (error) {
    if (envelope.type !== "sendText" || !sessionId || !isCommandDeliveryUnknown(error) || !agent.queryCommandResult) {
      throw error;
    }
    const result = await agent.queryCommandResult({
      workspacePath, workspaceIdentity, remoteSessionId, key: { sessionId, commandId },
    }).catch((queryError: unknown) => {
      throw new AggregateError([error, queryError], COMMAND_QUERY_UNAVAILABLE_REASON);
    });
    if (result === "unknown" || result.commandId !== commandId || result.reasonCode === COMMAND_QUERY_UNAVAILABLE_REASON) {
      throw error;
    }
    ack = result;
  }
  return assertSessionWriteAck(envelope, ack);
}

// 修复原因（2026-12-27）：两层分列清单会漏掉能触发会话审批的插件候选入口。共用写面，
// 但 Source 用连接写门、Agent 用原 worktree/Worker 检查，附件仍取已注入可信 carrier 的方法。
export function guardSessionWrites(
  base: IZCodeAgentService,
  guard: <P extends ZCodeAgentSessionTarget, R>(
    method: (params: P) => Promise<R>, existingOnly?: boolean,
  ) => (params: P) => Promise<R>,
  attachments: Partial<IZCodeAgentService> = base,
) {
  const protect = <P extends ZCodeAgentSessionTarget, R>(method: (params: P) => Promise<R>, existingOnly = false) =>
    guard((params: P) => method.call(base, params), existingOnly);
  return {
    resumeSession: protect(base.resumeSession),
    sendPrompt: protect(base.sendPrompt),
    compactSession: protect(base.compactSession),
    goalSession: protect(base.goalSession),
    setModel: protect(base.setModel),
    setThoughtLevel: protect(base.setThoughtLevel),
    setMode: protect(base.setMode),
    ensureSessionReady: protect(base.ensureSessionReady),
    stopSessionRuntime: protect(base.stopSessionRuntime, true),
    restartSessionRuntime: protect(base.restartSessionRuntime),
    ...(base.getPluginMentionItems ? { getPluginMentionItems: protect(base.getPluginMentionItems, true) } : {}),
    attachmentBeginV4: protect(attachments.attachmentBeginV4!),
    attachmentChunkV4: protect(attachments.attachmentChunkV4!),
    attachmentCommitV4: protect(attachments.attachmentCommitV4!),
    attachmentAbortV4: protect(attachments.attachmentAbortV4!),
  } satisfies Partial<IZCodeAgentService>;
}
