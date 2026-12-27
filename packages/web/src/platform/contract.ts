import type { IPlatformService, SaveFileRequest, SaveFileResult } from "@zcode/shared";
import type { registerBaseWorkspaceServices } from "@zcode/ui";

/** 和 Root 使用同一个公开的 SDK accessor，不在 Web 包复制 RPC 接口。 */
export type WebServices = Parameters<typeof registerBaseWorkspaceServices>[0];

/** SDK 槽只归页面入口；适配层既不能自行重连，也不另建一套命令错误或凭据。 */
export interface WebAttachmentSource {
  readonly services: WebServices;
  /** 原代理收窄定向入口后，只通知当前页面重绘；不创建第二份权限状态。 */
  onReadOnly?(): void;
  /** 只有带信封的 V4 命令有 operation；直连写只保留物理代及实际投递阶段。 */
  captureStaleWriteError(
    request?: Parameters<WebServices["zcodeAgentService"]["sendConversationCommandV4"]>[0],
  ): (outcome: "not-started" | "unknown") => Error;
}

/** 页面只固定逻辑目标；remoteSessionId 是 UI 注册表端点，不是物理连接号。 */
export interface WebTarget {
  readonly key: string;
  readonly namespace: string;
  readonly serverId: string;
  readonly virtualProjects: boolean;
  readonly routes: readonly WebRoute[];
  readonly session?: Omit<WebSessionLink, "readOnly"> & {
    readOnly: boolean;
    readonly route: WebRoute;
  };
}

interface WebRoute {
  readonly path: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
}

export interface WebSessionLink {
  readonly sessionId: string;
  readonly workspace?: string;
  /** 入口限制只可收窄。false 也不代表 Source 授权。 */
  readOnly: boolean;
}

/** 每次重连都用新的 SDK 代理和 Host 授予的 connectionId，不继承任何会话写租约。 */
export interface WebAttachment {
  readonly target: WebTarget;
  readonly services: WebServices;
  readonly signal: AbortSignal;
  readonly generation: number;
  readonly connectionId: string;
  readonly clientNamespace: string;
}

export type { IPlatformService, SaveFileRequest, SaveFileResult };

export type CreateWebPlatform = () => IPlatformService;
export type SaveBrowserFile = (request: SaveFileRequest) => Promise<SaveFileResult>;
