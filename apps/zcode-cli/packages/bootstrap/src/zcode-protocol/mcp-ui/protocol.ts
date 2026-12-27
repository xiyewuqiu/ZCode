import { SessionEventType, createEventId } from "@zcode/contracts";
import {
  zcodeMcpReadResourceParamsSchema,
  zcodeMcpUiCallToolParamsSchema,
  zcodeMcpUiCancelCallParamsSchema,
  zcodeMcpUiCloseInstanceParamsSchema,
  zcodeMcpUiListResourcesParamsSchema,
  zcodeMcpUiOpenInstanceParamsSchema,
  zcodeMcpUiReadResourceParamsSchema,
  zcodeMcpUiResourceSubscriptionParamsSchema,
  type ZCodeMcpReadResourceResult,
  type ZCodeMcpUiCallToolResult,
  type ZCodeMcpUiCancelCallResult,
  type ZCodeMcpUiListResourceTemplatesResult,
  type ZCodeMcpUiListResourcesResult,
  type ZCodeMcpUiReadResourceResult,
} from "@zcode/shared";
import {
  ProtocolRequestError,
  parseParams,
  requireSession,
  type ZCodeProtocolAgentServerContext,
} from "../server-types.js";
import { getSessionLifecycle } from "../session-residency.js";
import { getMcpUiAppToolRegistry } from "./appToolsProtocol.js";
import {
  McpUiNotSupportedError,
  McpUiResourceRejectedError,
  McpUiServerScopeError,
  McpUiToolAccessError,
} from "./contract.js";
import { clearMcpUiInstanceCalls, createMcpUiHandlers } from "./handlers.js";
import { mcpUiInstances } from "./instances.js";
import { createMcpUiSessionAccess } from "./sessionAccess.js";

/** 宿主读取页面入口资源，URI 必须与实例绑定的资源完全一致。 */
export async function readMcpUiResource(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  signal?: AbortSignal,
): Promise<ZCodeMcpReadResourceResult> {
  const params = parseParams(zcodeMcpReadResourceParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcp/readResource" });
  const active = mcpUiInstances.validate(
    params.instance,
    params,
    record.app.getMcpAppConnectionSnapshot(params.serverName),
  );
  if (active.binding.resourceUri !== params.uri)
    throw new ProtocolRequestError(-32602, "MCP App resource binding mismatch");
  return translateScopeError(() =>
    createMcpUiHandlers({ logger: context.logger }).readResource(
      createMcpUiSessionAccess(record, params),
      params,
      { signal },
    ),
  );
}

/** 页面调用绑定服务器上对 App 可见的工具，沿用会话授权，不创建对话回合。 */
export async function callMcpUiTool(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  signal?: AbortSignal,
): Promise<ZCodeMcpUiCallToolResult> {
  const params = parseParams(zcodeMcpUiCallToolParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcp/uiCallTool" });
  return translateScopeError(() =>
    createMcpUiHandlers({ logger: context.logger }).callTool(
      createMcpUiSessionAccess(record, params),
      params,
      { signal },
    ),
  );
}

/** 按实例和 callId 取消页面工具调用；先到的取消也阻止后续同号执行。 */
export async function cancelMcpUiToolCall(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodeMcpUiCancelCallResult> {
  const params = parseParams(zcodeMcpUiCancelCallParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcp/uiCancelCall" });
  return translateScopeError(async () =>
    createMcpUiHandlers({ logger: context.logger }).cancelToolCall(
      createMcpUiSessionAccess(record, params),
      params,
    ),
  );
}

/** 列出绑定服务器的资源，透传分页游标。 */
export async function listMcpUiResources(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  signal?: AbortSignal,
): Promise<ZCodeMcpUiListResourcesResult> {
  const params = parseParams(zcodeMcpUiListResourcesParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcp/uiListResources" });
  return translateScopeError(() =>
    createMcpUiHandlers({ logger: context.logger }).listResources(
      createMcpUiSessionAccess(record, params),
      params,
      { signal },
    ),
  );
}

/** 列出绑定服务器的资源模板；不读取资源正文。 */
export async function listMcpUiResourceTemplates(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  signal?: AbortSignal,
): Promise<ZCodeMcpUiListResourceTemplatesResult> {
  const params = parseParams(zcodeMcpUiListResourcesParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, {
    operation: "mcp/uiListResourceTemplates",
  });
  return translateScopeError(() =>
    createMcpUiHandlers({ logger: context.logger }).listResourceTemplates(
      createMcpUiSessionAccess(record, params),
      params,
      { signal },
    ),
  );
}

/** 订阅者按会话、实例 token 和代际区分，不能借用另一页面的订阅。 */
export async function subscribeMcpUiResource(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  signal?: AbortSignal,
): Promise<Record<string, never>> {
  const params = parseParams(zcodeMcpUiResourceSubscriptionParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, {
    operation: "mcp/uiSubscribeResource",
  });
  await translateScopeError(() =>
    createMcpUiHandlers({ logger: context.logger }).subscribeResource(
      createMcpUiSessionAccess(record, params),
      params,
      { signal },
    ),
  );
  return {};
}

export async function unsubscribeMcpUiResource(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  signal?: AbortSignal,
): Promise<Record<string, never>> {
  const params = parseParams(zcodeMcpUiResourceSubscriptionParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, {
    operation: "mcp/uiUnsubscribeResource",
  });
  await translateScopeError(() =>
    createMcpUiHandlers({ logger: context.logger }).unsubscribeResource(
      createMcpUiSessionAccess(record, params),
      params,
      { signal },
    ),
  );
  return {};
}

/** 页面读取绑定服务器的资源，执行 MIME 和 8 MiB 总量检查，并去掉 `_meta`。 */
export async function readMcpUiResourceForUi(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  signal?: AbortSignal,
): Promise<ZCodeMcpUiReadResourceResult> {
  const params = parseParams(zcodeMcpUiReadResourceParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcp/uiReadResource" });
  return translateScopeError(() =>
    createMcpUiHandlers({ logger: context.logger }).readResourceForUi(
      createMcpUiSessionAccess(record, params),
      params,
      { signal },
    ),
  );
}

async function translateScopeError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof McpUiServerScopeError) {
      throw new ProtocolRequestError(error.code, error.message, {
        serverName: error.serverName,
      });
    }
    if (error instanceof McpUiToolAccessError) {
      throw new ProtocolRequestError(error.code, error.message, {
        reason: error.reason,
        serverName: error.serverName,
        toolName: error.toolName,
      });
    }
    if (error instanceof McpUiNotSupportedError) {
      throw new ProtocolRequestError(error.code, error.message, {
        reason: error.reason,
        serverName: error.serverName,
        operation: error.operation,
      });
    }
    if (error instanceof McpUiResourceRejectedError) {
      throw new ProtocolRequestError(error.code, error.message, {
        reason: error.reason,
        uri: error.uri,
        ...error.detail,
      });
    }
    throw error;
  }
}

/** 恢复会话并核验目标服务器，只有原会话和有效连接仍匹配时才签发实例。 */
export async function openMcpUiInstance(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeMcpUiOpenInstanceParamsSchema, rawParams);
  // 修复原因：历史订阅先于冷恢复完成时，直接取会话会误报不存在。复用生命周期控制器的恢复请求。
  await getSessionLifecycle(context).ensureReady(params.sessionId);
  const record = requireSession(context, params.sessionId, { operation: "mcp/uiOpenInstance" });
  // 会话就绪不保证目标 MCP 已连接；这里仅等待目标服务器。
  let source = await record.app.waitForMcpAppConnection(params.serverName);
  if (!source && context.sessions.get(params.sessionId) === record) {
    // 修复原因：等待结束时目标连接仍可能处于失败态。仅在打开时尝试重连一次，不能借此重放旧调用。
    await record.app.reconnectMcpAppConnection(params.serverName);
    source = record.app.getMcpAppConnectionSnapshot(params.serverName);
  }
  const current = record.app.getMcpAppConnectionSnapshot(params.serverName);
  if (
    context.sessions.get(params.sessionId) !== record ||
    !source ||
    current?.identity !== source.identity ||
    current.generation !== source.generation
  )
    throw new ProtocolRequestError(-32001, "MCP App connection is unavailable");
  const lease = mcpUiInstances.open(
    {
      workspace: params.workspace.workspaceIdentity?.trim() || params.workspace.workspacePath,
      accountContext: params.accountContext,
      sessionId: params.sessionId,
      pluginId: params.pluginId,
      serverName: params.serverName,
      scopeId: params.scopeId,
      resourceUri: params.resourceUri,
      ownerWebContentsId: params.ownerWebContentsId,
    },
    source,
  );
  const active = mcpUiInstances.validate(lease, params, source);
  if (active.watched) return lease;
  active.watched = true;
  active.onActivity = (callId, activity) =>
    context.v4Gateway?.ingest(params.sessionId, {
      id: createEventId(),
      sessionId: params.sessionId as never,
      type: SessionEventType.PluginUiAppToolCallRequested,
      timestamp: new Date(),
      traceId: String(record.traceContext.traceId) as never,
      sequenceNumber: 0,
      payload: {
        pluginId: params.pluginId,
        serverName: params.serverName,
        subscribers: [{ scopeId: lease.token, generation: lease.generation, instance: lease }],
        callId,
        toolName: "",
        arguments: {},
        activity,
      },
    });
  const off = record.app.onMcpAppConnectionInvalidated(params.serverName, () =>
    mcpUiInstances.close(lease),
  );
  active.cancel.signal.addEventListener(
    "abort",
    () => {
      off();
      clearMcpUiInstanceCalls(params.sessionId, lease.token);
      getMcpUiAppToolRegistry(context).unregister(params.sessionId, {
        scopeId: lease.token,
        generation: lease.generation,
      });
      void record.app
        .unsubscribeMcpResourcesForUi(`${params.sessionId}|${lease.token}|`)
        .catch(() => undefined);
      context.v4Gateway?.ingest(params.sessionId, {
        id: createEventId(),
        sessionId: params.sessionId as never,
        type: SessionEventType.PluginUiInstanceClosed,
        timestamp: new Date(),
        traceId: String(record.traceContext.traceId) as never,
        sequenceNumber: 0,
        payload: {
          pluginId: params.pluginId,
          serverName: params.serverName,
          subscribers: [{ scopeId: lease.token, generation: lease.generation, instance: lease }],
        },
      });
    },
    { once: true },
  );
  return lease;
}
/** 仅空闲回收时检查执行占用；显式关闭先撤销实例，再等待对应资源退订。 */
export async function closeMcpUiInstance(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeMcpUiCloseInstanceParamsSchema, rawParams);
  const active = mcpUiInstances.find(params.instance.token);
  // 清理允许连接已经断开，但不能用另一来源或会话的凭证撤销当前实例。
  if (active) mcpUiInstances.validate(params.instance, params, active.source);
  if (params.onlyIfIdle && mcpUiInstances.isBusy(params.instance)) return { closed: false };
  if (mcpUiInstances.close(params.instance)) {
    getMcpUiAppToolRegistry(context).unregister(params.sessionId, {
      scopeId: params.instance.token,
      generation: params.instance.generation,
    });
    await context.sessions
      .get(params.sessionId)
      ?.app.unsubscribeMcpResourcesForUi(`${params.sessionId}|${params.instance.token}|`);
  }
  return { closed: true };
}

/** 校验当前凭证和连接快照，不触发会话恢复或服务器重连。 */
export async function validateMcpUiInstance(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeMcpUiCloseInstanceParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcp/uiValidateInstance" });
  mcpUiInstances.validate(
    params.instance,
    params,
    record.app.getMcpAppConnectionSnapshot(params.serverName),
  );
  return {};
}
