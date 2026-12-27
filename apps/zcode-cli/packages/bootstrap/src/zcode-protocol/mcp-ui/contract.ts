// Agent 侧资源和工具处理器的内部类型。协议入口先用 @zcode/shared schema 校验请求。

import type {
  McpUiPluginScope,
  McpUiResourceHandlers,
  McpUiResourceSessionAccess,
} from "./resourceContract.js";
export * from "./resourceContract.js";

export interface McpUiReadResourceParams extends McpUiPluginScope {
  uri: string;
}

export interface McpUiResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
}

export interface McpUiReadResourceResult {
  contents: McpUiResourceContent[];
}

/** 页面读取结果仅保留内容字段，不转发资源的 `_meta`。 */
export interface McpUiReadResourceForUiResult {
  contents: Array<Pick<McpUiResourceContent, "uri" | "mimeType" | "text" | "blob">>;
}

export interface McpUiCallToolParams extends McpUiPluginScope {
  toolName: string;
  arguments?: Record<string, unknown>;
  /** 宿主生成的必填调用 id；接纳、取消与终态去重共用。 */
  callId: string;
}

export interface McpUiCancelCallParams extends McpUiPluginScope {
  callId: string;
}
export interface McpUiCancelCallResult {
  /** false 表示未找到在途调用；取消先到也会登记终态，阻止同一凭证下的迟到调用。 */
  cancelled: boolean;
}

export interface McpUiCallToolResult {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/**
 * 处理器依赖的最小 session 视图：由 bootstrap 的 session record 适配，
 * 处理器不直接接触 ZCodeApp 或 mcpPort 的其余能力。
 */
export interface McpUiSessionAccess extends McpUiResourceSessionAccess {
  /** serverName 是否是本 session 已配置的 MCP server（插件 server 与普通 MCP server 同一张表）。 */
  hasMcpServer(serverName: string): Promise<boolean>;
  /** 工具可见性（`_meta.ui.visibility` 归一化结果）；工具不存在返回 null。 */
  getToolVisibility(
    serverName: string,
    toolName: string,
  ): Promise<readonly ("model" | "app")[] | null>;
  readResource(
    serverName: string,
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<McpUiReadResourceResult>;
  callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> | undefined,
    options?: { signal?: AbortSignal },
  ): Promise<McpUiCallToolResult>;
  /** 返回原始资源；页面可见字段、大小和 MIME 在处理器中校验。 */
  readResourceForUi(
    serverName: string,
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<McpUiReadResourceResult>;
}

/**
 * 当前会话没有配置该服务器时映射为 -32602。服务器存在不能替代实例凭证和插件绑定校验。
 */
export class McpUiServerScopeError extends Error {
  readonly code = -32602;
  constructor(readonly serverName: string) {
    super(`MCP server "${serverName}" is not available in this session`);
    this.name = "McpUiServerScopeError";
  }
}

/**
 * UI 调用了不存在或 model-only 的工具。归属校验通过不代表调用方有资格：
 * `visibility` 不含 "app" 的工具只给模型用。映射为 JSON-RPC -32602。
 */
export class McpUiToolAccessError extends Error {
  readonly code = -32602;
  constructor(
    readonly reason: "tool_not_found" | "tool_not_app_visible",
    readonly serverName: string,
    readonly toolName: string,
  ) {
    super(
      reason === "tool_not_found"
        ? `MCP tool "${toolName}" is not available on server "${serverName}"`
        : `MCP tool "${toolName}" on server "${serverName}" is not visible to plugin UI`,
    );
    this.name = "McpUiToolAccessError";
  }
}

/** 页面读取超过 8 MiB、MIME 不允许或 blob 缺少 MIME 时映射为 -32001。 */
export class McpUiResourceRejectedError extends Error {
  readonly code = -32001;
  constructor(
    readonly reason: "too_large" | "mime_not_allowed",
    readonly uri: string,
    readonly detail: { bytes?: number; maxBytes?: number; mimeType?: string },
  ) {
    super(
      reason === "too_large"
        ? `MCP resource "${uri}" is ${detail.bytes} bytes, exceeding the ${detail.maxBytes} byte limit for plugin UI reads`
        : `MCP resource "${uri}" has mimeType "${detail.mimeType}" which is not allowed for plugin UI reads`,
    );
    this.name = "McpUiResourceRejectedError";
  }
}

export interface McpUiHandlers extends McpUiResourceHandlers<McpUiSessionAccess> {
  readResource(
    access: McpUiSessionAccess,
    params: McpUiReadResourceParams,
    options?: { signal?: AbortSignal },
  ): Promise<McpUiReadResourceResult>;
  callTool(
    access: McpUiSessionAccess,
    params: McpUiCallToolParams,
    options?: { signal?: AbortSignal },
  ): Promise<McpUiCallToolResult>;
  /** 按会话、实例 token 和 callId 取消，不能影响另一实例的同名调用。 */
  cancelToolCall(
    access: McpUiSessionAccess,
    params: McpUiCancelCallParams,
  ): Promise<McpUiCancelCallResult>;
  readResourceForUi(
    access: McpUiSessionAccess,
    params: McpUiReadResourceParams,
    options?: { signal?: AbortSignal },
  ): Promise<McpUiReadResourceForUiResult>;
}
