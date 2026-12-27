import {
  createSessionEvent,
  SessionEventType,
  type PluginDiscoveryCandidate,
  type PluginDiscoveryContext,
  type SessionId,
  type TraceId,
  type TurnId,
} from "@zcode/contracts";
import {
  boundPluginLocalizedText,
  pluginInstallRequestPayloadSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

/** 先登记再发布；卡片动作只认 install，未知/迟到应答绝不能批准。 */
export async function confirmPluginInstall(
  server: ZCodeProtocolAgentServerContext,
  plugin: PluginDiscoveryCandidate,
  reason: string,
  context: PluginDiscoveryContext,
): Promise<boolean> {
  // 安装确认没有反向 RPC，单清理 pendingClientRequests 不会唤醒它。登记和等待
  // 必须绑定同一工具及连接代，不能让新 sink 回答旧卡片。
  const signal = server.v4Interactions.bindOwnerSignal(context.signal);
  signal.throwIfAborted();
  if (!context.emitEvent) throw new Error("plugin_install_interaction_unavailable");
  const interactionId = `plugin-install:${context.sessionId}:${context.toolCallId}`;
  const request = pluginInstallRequestPayloadSchema.parse({
    kind: "pluginInstall",
    pluginId: plugin.pluginId,
    name: plugin.name,
    displayName: plugin.displayName,
    displayNameI18n: boundPluginLocalizedText(plugin.displayNameI18n),
    description: plugin.description,
    descriptionI18n: boundPluginLocalizedText(plugin.descriptionI18n),
    icon: plugin.icon,
    reason,
    action: plugin.action,
    scope: plugin.scope,
    toolCallId: context.toolCallId,
  });
  const response = Promise.withResolvers<boolean>();
  // 登记被替换或显式撤销时工具信号不一定取消；由原登记直接唤醒，不能只监听工具。
  const cancel = () => response.reject(signal.reason ?? new Error("Plugin installation cancelled"));
  const unregister = server.v4Interactions.register(
    interactionId,
    (value) => response.resolve(
      value.optionId === "install" && value.action !== "decline" && value.action !== "cancel",
    ),
    { sessionId: context.sessionId, kind: "pluginInstall", turnId: context.turnId, signal },
    cancel,
  );
  let decision: "install" | "skip" | "cancel" = "cancel";
  const emit = async (
    type:
      | typeof SessionEventType.PluginInstallRequested
      | typeof SessionEventType.PluginInstallResolved,
    payload: unknown,
  ) =>
    context.emitEvent!(
      createSessionEvent(type, context.sessionId as SessionId, payload, {
        turnId: context.turnId as TurnId | undefined,
        traceId: context.traceId as TraceId,
      }),
    );
  // 应答会立即摘掉登记监听，但此时发布可能仍未完成。等待发布期间单独观察原连接。
  const published = Promise.withResolvers<void>();
  const abortPublish = () => published.reject(signal.reason);
  signal.addEventListener("abort", abortPublish, { once: true });
  try {
    if (signal.aborted) abortPublish();
    else if (unregister.isLatest()) {
      void emit(SessionEventType.PluginInstallRequested, { interactionId, request })
        .then(published.resolve, published.reject);
    }
    const [accepted] = await Promise.all([response.promise, published.promise]);
    signal.throwIfAborted();
    if (!unregister.isLatest()) throw new Error("Plugin installation superseded");
    decision = accepted ? "install" : "skip";
  } finally {
    signal.removeEventListener("abort", abortPublish);
    unregister();
    // 旧投影按 toolCallId 清卡，不识别登记代。旧 finally 不能删掉新卡。
    if (unregister.isLatest()) {
      await emit(SessionEventType.PluginInstallResolved, {
        interactionId,
        pluginId: plugin.pluginId,
        toolCallId: context.toolCallId,
        decision,
        turnId: context.turnId,
      });
    }
  }
  signal.throwIfAborted();
  if (!unregister.isLatest()) throw new Error("Plugin installation superseded");
  return decision === "install";
}
