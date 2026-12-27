// 浏览器安全的 zcode-agent 公开入口。
// 进程、stdio、连接 scope 和 Source 写入适配器属于 @zcode/services/node 的 Host 装配面，
// 不在这里导出值，避免 renderer 通过服务契约加载 Node-only 依赖。
export {
  IZCodeAgentService,
  ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE,
} from "./zcodeAgent.js";
export type * from "./zcodeAgent.js";
export {
  isZCodeAgentModelSelectionBasisUnsupportedError,
  ZCodeAgentModelSelectionBasisUnsupportedError,
  isZCodeAgentMcpStatusModeUnsupportedError,
  ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE,
  ZCodeAgentMcpStatusModeUnsupportedError,
} from "./zcodeAgentErrors.js";
export type {
  ZCodeAgentConnectionScope,
  ZCodeAgentV4ClientMode,
  ZCodeAgentV4ConnectionContext,
} from "./zcodeAgentConnectionScope.js";
