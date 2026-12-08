import type { TelemetryEventPayload } from "@zcode/shared";
import type { ConversationTelemetryInput } from "@zcode/shared/zcode-protocol-v4";

/**
 * 远端（手机）会话埋点已下线：不再构造 ConversationTelemetryEngine、不缓存执行身份、
 * 不向 Desktop 转发 message_completion / agent_step。acceptFact 恒为 false，调用方
 * 继续按「未消费」处理即可，不会产生队列或定时器。
 */
export class RemoteConversationTelemetry {
  constructor(_options: {
    workspaceScopeKey: string;
    workspaceTelemetryDetail: {
      workspace_kind: "local" | "remote";
      remote_kind: "" | "ssh" | "wsl" | "docker" | "server";
    };
    report: (event: TelemetryEventPayload) => Promise<void>;
  }) {}

  acceptFact(_fact: ConversationTelemetryInput): boolean {
    return false;
  }

  flushReportsForTest(): Promise<void> {
    return Promise.resolve();
  }

  dispose(): void {}
}
