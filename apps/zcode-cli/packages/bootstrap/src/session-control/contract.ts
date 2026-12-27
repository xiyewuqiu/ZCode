import type { AppSessionControl, AppSessionTrustedContext } from "@zcode/session-control/contracts";
import type { ZCodeProtocolAgentServerContext } from "../zcode-protocol/server-types.js";

/** 来自启动装配的根会话与反向请求通道；路径、身份和来源在每次调用前分别核对。 */
export interface AppSessionControlBindingOptions {
  requestClient: ZCodeProtocolAgentServerContext["requestClient"];
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sourceServerId?: string;
}
/** 仅供根会话工具使用的 Host 代理；最终授权由 Host 依据实际连接重建。 */
export interface AppSessionControlBinding {
  kind: "app";
  control: AppSessionControl;
  /** 返回绑定身份；工具执行时另行注入本次 toolCallId、追踪信息和取消信号。 */
  context(): AppSessionTrustedContext;
}
