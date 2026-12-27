import type { Event, IDisposable } from "@zcode/rpc";
import type { ZCodeProtocolMessage } from "@zcode/shared";

export type ZCodeProtocolTransportKind = "stdio" | "websocket" | "memory";

/** 连接已关闭。流错误或协议解析失败也可触发，此时未必已有进程退出信息。 */
export interface ZCodeProtocolTransportClosedEvent {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  reason?: string;
}

/** 传输单条协议消息；请求关联、响应超时和业务准入不由传输层判定。 */
export interface ZCodeProtocolTransport extends IDisposable {
  readonly kind: ZCodeProtocolTransportKind;
  readonly onMessage: Event<ZCodeProtocolMessage>;
  readonly onClose: Event<ZCodeProtocolTransportClosedEvent>;
  /** 仅等待传输写入，不等待对端应答或命令执行。 */
  send(message: ZCodeProtocolMessage): Promise<void>;
  /** 支持等待清理的实现可接收绝对截止时间（Unix 毫秒），不是相对时长。 */
  disposeAndWait?(options?: { deadlineAtMs?: number }): Promise<void>;
}
