import {
  InternalChannels,
  scopedServicePortPayloadSchema,
  type ScopedServicePortPayload,
} from "@zcode/shared";

export type RemoteWorkspaceServicePortRegistration = ScopedServicePortPayload & {
  port: MessagePort;
};

function isWorkspaceBridgeMessage(event: MessageEvent): boolean {
  // 只接受本窗口 postMessage 的浏览器投递，合成事件不能登记或摘除 attachment。
  return event.isTrusted && event.source === window;
}

export function parseRemoteWorkspaceServicePortMessage(
  event: MessageEvent,
): RemoteWorkspaceServicePortRegistration | null {
  if (
    !isWorkspaceBridgeMessage(event) ||
    typeof event.data !== "object" ||
    event.data === null ||
    !("type" in event.data) ||
    event.data.type !== InternalChannels.ScopedServicePort
  ) {
    return null;
  }
  if (event.ports.length !== 1) {
    // 解析失败时入口负责关闭首端口；其余没有接管方。
    for (const extra of event.ports.slice(1)) extra.close();
    return null;
  }
  const port = event.ports[0];
  const { type: _type, ...payload } = event.data;
  const parsed = scopedServicePortPayloadSchema.safeParse(payload);
  if (!port || !parsed.success) return null;
  return {
    ...parsed.data,
    port,
  };
}

export function parseRemoteWorkspaceServicePortReleasedMessage(
  event: MessageEvent,
): Pick<RemoteWorkspaceServicePortRegistration, "attachmentId" | "sessionId"> | null {
  if (!isWorkspaceBridgeMessage(event)) return null;
  const data = event.data as {
    type?: unknown;
    attachmentId?: unknown;
    sessionId?: unknown;
  } | null;
  if (
    data?.type !== InternalChannels.ScopedServicePortReleased ||
    typeof data.attachmentId !== "string" ||
    typeof data.sessionId !== "string"
  ) {
    return null;
  }
  return { attachmentId: data.attachmentId, sessionId: data.sessionId };
}

export function notifyRemoteWorkspaceServicePortReady(
  payload: Pick<RemoteWorkspaceServicePortRegistration, "attachmentId" | "sessionId">,
  postMessage: (message: unknown, targetOrigin: string) => void = window.postMessage.bind(window),
): void {
  postMessage(
    {
      type: InternalChannels.ScopedServicePortReady,
      attachmentId: payload.attachmentId,
      sessionId: payload.sessionId,
    },
    "*",
  );
}
