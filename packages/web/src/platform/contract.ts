import type { IPlatformService, SaveFileRequest, SaveFileResult } from "@zcode/shared";
import type { registerBaseWorkspaceServices } from "@zcode/ui";

/** 和 Root 使用同一个公开的 SDK accessor，不在 Web 包复制 RPC 接口。 */
export type WebServices = Parameters<typeof registerBaseWorkspaceServices>[0];

/** SDK 槽只归页面入口；适配层既不能自行重连，也不另建一套命令错误或凭据。 */
export interface WebAttachmentSource {
  readonly services: WebServices;
  staleCommand(
    request: Parameters<WebServices["zcodeAgentService"]["sendConversationCommandV4"]>[0],
    outcome: "not-started" | "unknown",
  ): Error;
}

/** 页面只固定逻辑目标；remoteSessionId 是 UI 注册表端点，不是物理连接号。 */
export interface WebTarget {
  readonly key: string;
  readonly namespace: string;
  readonly serverId: string;
  readonly virtualProjects: boolean;
  readonly routes: readonly {
    path: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  }[];
}

/** 每次重连都用新的 SDK 代理和 Host 授予的 connectionId，不继承任何会话写租约。 */
export interface WebAttachment {
  readonly target: WebTarget;
  readonly services: WebServices;
  readonly signal: AbortSignal;
  readonly connectionId: string;
  readonly clientNamespace: string;
}

export type { IPlatformService, SaveFileRequest, SaveFileResult };

export type CreateWebPlatform = () => IPlatformService;
export type SaveBrowserFile = (request: SaveFileRequest) => Promise<SaveFileResult>;
