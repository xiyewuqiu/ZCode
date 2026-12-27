// 原始 -32602 文案来自旧 Agent schema，跨 RPC 后 UI 不能靠易变字符串识别能力缺失。
// ChannelClient 会保留 error.code，因此用稳定 code 驱动设置页停止 status-only 轮询。
export const ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE =
  "ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED";

export class ZCodeAgentMcpStatusModeUnsupportedError extends Error {
  readonly code = ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE;

  constructor() {
    super("The connected ZCode Agent does not support MCP status-only refresh");
    this.name = "ZCodeAgentMcpStatusModeUnsupportedError";
  }
}

// RPC 反序列化后不再保证 Error 原型，只比较稳定的 code，不匹配名称或文案。
function hasAgentErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

export function isZCodeAgentMcpStatusModeUnsupportedError(error: unknown): boolean {
  return hasAgentErrorCode(error, ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE);
}

export const ZCODE_AGENT_MODEL_SELECTION_BASIS_UNSUPPORTED_ERROR_CODE =
  "ZCODE_AGENT_MODEL_SELECTION_BASIS_UNSUPPORTED";

/** 旧 CLI 不支持接纳时的选择校验；不能通过剥离依据恢复发送。 */
export class ZCodeAgentModelSelectionBasisUnsupportedError extends Error {
  readonly code = ZCODE_AGENT_MODEL_SELECTION_BASIS_UNSUPPORTED_ERROR_CODE;

  constructor(cause?: unknown) {
    super("The target CLI cannot safely accept this input. Upgrade the target CLI and retry.", {
      cause,
    });
    this.name = "ModelSelectionBasisUnsupportedError";
  }
}

export function isZCodeAgentModelSelectionBasisUnsupportedError(error: unknown): boolean {
  return hasAgentErrorCode(error, ZCODE_AGENT_MODEL_SELECTION_BASIS_UNSUPPORTED_ERROR_CODE);
}
