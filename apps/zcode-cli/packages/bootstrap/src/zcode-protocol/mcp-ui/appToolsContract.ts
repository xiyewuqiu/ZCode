import type { McpAppsAppToolCallResult, McpAppsAppToolDescriptor } from "@zcode/shared/mcp-apps";
import type { McpUiPluginScope } from "./resourceContract.js";

/** 会话内的页面工具地址：scopeId 和 generation 分别匹配实例凭证的 token 和代际。 */
export interface McpUiAppToolInstance {
  scopeId: string;
  generation: number;
}
export interface McpUiRegisterAppToolsParams extends McpUiPluginScope, McpUiAppToolInstance {
  tools: McpAppsAppToolDescriptor[];
}
/** 仅列出本实例最终被运行时接纳并暴露给模型的工具。 */
export interface McpUiRegisterAppToolsResult {
  tools: Array<{ name: string; modelName: string }>;
}
export interface McpUiUnregisterAppToolsParams extends McpUiPluginScope, McpUiAppToolInstance {}
export interface McpUiUnregisterAppToolsResult {
  removed: number;
}
export interface McpUiAppToolCallParams extends McpUiPluginScope, McpUiAppToolInstance {
  callId: string;
}
export interface McpUiResolveAppToolCallParams extends McpUiAppToolCallParams {
  result?: McpAppsAppToolCallResult;
  error?: { message: string };
}
export interface McpUiAppToolAcceptedResult {
  accepted: boolean;
}
