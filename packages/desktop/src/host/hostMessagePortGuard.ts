import { HostMessageTypes, hostIncomingMessageSchema } from "@zcode/shared";

export interface CloseableTransferredPort {
  close(): void;
}

export interface HostIncomingMessageEventLike {
  data: unknown;
  ports: readonly CloseableTransferredPort[];
}

function closeTransferredPort(port: CloseableTransferredPort | undefined): void {
  try {
    port?.close();
  } catch {
    // rejection cleanup 是 best effort；close 异常不能遮蔽原始 schema/初始化错误。
  }
}

export function closeUnclaimedPorts(event: HostIncomingMessageEventLike, claimed = 0): void {
  for (let i = claimed; i < event.ports.length; i++) closeTransferredPort(event.ports[i]);
}

/** schema invalid 时 transferred port 不会再被任何 ChannelServer 接管，必须就地关闭。 */
export function parseHostIncomingMessageEvent(
  event: HostIncomingMessageEventLike,
): ReturnType<typeof hostIncomingMessageSchema.safeParse> {
  // clean pnpm install 下 zod 会位于 @zcode/shared 私有 node_modules；导出函数若
  // 依赖推断返回型，.d.ts 会引用不可移植的私有 ZodSafeParseResult 路径。
  const result = hostIncomingMessageSchema.safeParse(event.data);
  // InitLocal 只装配进程。它没有 Main 可撤销的 attachmentId，夹带的端口不能变成隐式写连接。
  const takesPort = result.success && (
    result.data.type === HostMessageTypes.AttachServicePort ||
    result.data.type === HostMessageTypes.UpdateDataBaseDir
  );
  closeUnclaimedPorts(event, takesPort ? 1 : 0);
  return result;
}

/** AttachServicePort 早于 activeServices 就绪时拒绝并关闭，避免远端 RPC 永久 pending。 */
export function rejectUnavailableAttachedServicePort(
  port: CloseableTransferredPort,
  servicesReady: boolean,
): boolean {
  if (servicesReady) return false;
  closeTransferredPort(port);
  return true;
}
