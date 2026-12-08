import type { McpServerTemplate } from "@zcode/shared";

/**
 * 内置可选 MCP 模板。
 *
 * 全部是本地 stdio server：Host 只提供配置，不安装依赖、不自动启用，也不修改现有
 * `mcp.servers` 默认值。用户选择模板后先以 `enabled: false` 写入，显式启用才由 Agent 拉起。
 *
 * 命令遵循仓库既有的 MCP 约定：
 * - `probe` 走 npx，使用官方 `mcp` 子命令；
 * - `code-graph-mcp` 是 PyPI 控制台脚本，走 uvx（需要用户本机已安装 uv）。
 */
export const BUILTIN_MCP_SERVER_TEMPLATES: readonly McpServerTemplate[] = [
  {
    id: "probe",
    displayName: "Probe",
    description:
      "Local code search and AST structural queries for the workspace (npx @probelabs/probe).",
    config: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@probelabs/probe@latest", "mcp"],
      enabled: false,
    },
  },
  {
    id: "code-graph-mcp",
    displayName: "Code Graph MCP",
    description:
      "Local code graph for definitions, references, call chains and impact analysis (uvx code-graph-mcp).",
    config: {
      type: "stdio",
      command: "uvx",
      args: ["code-graph-mcp"],
      enabled: false,
    },
  },
];
