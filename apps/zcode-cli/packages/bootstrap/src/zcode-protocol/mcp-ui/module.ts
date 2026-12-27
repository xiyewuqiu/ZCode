/**
 * mcp-ui 模块清单（architecture-governance managed 模块）。
 * Agent 侧的实例凭证、资源订阅、双向工具调用和采样；会话访问由受限端口提供。
 */
export const mcpUiModule = {
  id: "mcp-ui",
  requires: ["zcode-cli", "shared", "mcp-apps-protocol"],
  provides: ["mcp-ui-handlers"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
