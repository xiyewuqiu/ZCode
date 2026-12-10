import type { McpPort, McpToolCallResult } from "@zcode/contracts";
import type {
  PromptEnhanceExternalEvidenceInput,
  PromptEnhanceExternalEvidenceProvider,
  PromptEnhanceExternalSource,
} from "@zcode/shared";

export type McpExternalEvidenceFailureCode =
  | "external_evidence_mcp_unavailable"
  | "external_evidence_mcp_tool_missing"
  | "external_evidence_mcp_tool_not_read_only"
  | "external_evidence_mcp_tool_error";

/**
 * MCP 外部证据检索的失败分类。服务层只把它映射为确定性状态并回退本地增强，
 * 不从错误文本解析原因。
 */
export class McpExternalEvidenceError extends Error {
  constructor(
    public readonly code: McpExternalEvidenceFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "McpExternalEvidenceError";
  }
}

export interface CreateMcpExternalEvidenceProviderOptions {
  /** 宿主已有的 MCP 端口；适配器只读快照并调用一个显式选择的工具。 */
  mcp: Pick<McpPort, "callTool" | "getToolSnapshot">;
  serverName: string;
  toolName: string;
  /** 把增强请求转成工具参数；缺省 { query: externalRetrieval.query ?? draft }。 */
  buildArguments?: (input: PromptEnhanceExternalEvidenceInput) => Record<string, unknown>;
  /** 单次工具调用超时；缺省交给 MCP server 配置。 */
  timeoutMs?: number;
  /** 最多返回多少条来源；1..5，默认 5。 */
  maxResults?: number;
}

/**
 * 只读 MCP 搜索工具 -> PromptEnhanceExternalEvidenceProvider。
 *
 * 约束：
 * - server/tool 由调用方显式选择，不做自动发现；
 * - server 必须 connected，tool 必须存在且声明 readOnlyHint；
 * - 只调用一次 tools/call，signal 透传；
 * - 结果只提取 URL/title/excerpt，正文不进入 system 段。
 */
export function createMcpExternalEvidenceProvider(
  options: CreateMcpExternalEvidenceProviderOptions,
): PromptEnhanceExternalEvidenceProvider {
  return {
    async retrieve(input) {
      const snapshot = options.mcp.getToolSnapshot()[options.serverName];
      if (!snapshot || snapshot.status.status !== "connected") {
        throw new McpExternalEvidenceError(
          "external_evidence_mcp_unavailable",
          `MCP server ${options.serverName} is not connected.`,
        );
      }
      const tool = snapshot.tools?.find((candidate) => candidate.toolName === options.toolName);
      if (!tool) {
        throw new McpExternalEvidenceError(
          "external_evidence_mcp_tool_missing",
          `MCP tool ${options.serverName}/${options.toolName} is not in the catalog.`,
        );
      }
      // readOnlyHint 是用户选择工具时的护栏，不是安全边界；MCP 规范要求客户端把
      // 不可信 server 的 annotations 当作声明而非保证。
      if (tool.annotations?.readOnlyHint !== true) {
        throw new McpExternalEvidenceError(
          "external_evidence_mcp_tool_not_read_only",
          `MCP tool ${options.serverName}/${options.toolName} is not marked read-only.`,
        );
      }
      const query = input.request.externalRetrieval?.query?.trim();
      const args =
        options.buildArguments?.(input) ?? {
          query: query || input.request.draft.trim(),
        };
      const result = await options.mcp.callTool(
        {
          serverName: options.serverName,
          toolName: options.toolName,
          arguments: args,
        },
        {
          signal: input.signal,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        },
      );
      if (result.isError) {
        throw new McpExternalEvidenceError(
          "external_evidence_mcp_tool_error",
          `MCP tool ${options.serverName}/${options.toolName} returned an error.`,
        );
      }
      return parseMcpExternalEvidenceResult(result, options.maxResults ?? 5);
    },
  };
}

function parseMcpExternalEvidenceResult(
  result: McpToolCallResult,
  maxResults: number,
): PromptEnhanceExternalSource[] {
  const limit = Math.max(1, Math.min(5, Math.floor(maxResults)));
  const retrievedAt = new Date().toISOString();
  const sources: PromptEnhanceExternalSource[] = [];
  const seen = new Set<string>();
  const add = (source: PromptEnhanceExternalSource): boolean => {
    const url = source.url.trim();
    if (!url || seen.has(url)) return false;
    seen.add(url);
    sources.push({
      url,
      ...(source.title?.trim() ? { title: source.title.trim() } : {}),
      retrievedAt: source.retrievedAt || retrievedAt,
      ...(source.excerpt?.trim() ? { excerpt: source.excerpt.trim() } : {}),
    });
    return sources.length >= limit;
  };

  const structured = result.structuredContent;
  const structuredItems = Array.isArray(structured)
    ? structured
    : isRecord(structured) && Array.isArray(structured.results)
      ? structured.results
      : [];
  for (const item of structuredItems) {
    if (!isRecord(item) || typeof item.url !== "string") continue;
    const excerpt =
      typeof item.excerpt === "string"
        ? item.excerpt
        : typeof item.snippet === "string"
          ? item.snippet
          : typeof item.description === "string"
            ? item.description
            : undefined;
    if (
      add({
        url: item.url,
        ...(typeof item.title === "string" ? { title: item.title } : {}),
        retrievedAt,
        ...(excerpt ? { excerpt } : {}),
      })
    ) {
      return sources;
    }
  }

  const text = result.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
  for (const line of text.split(/\r?\n/u)) {
    const match = /https?:\/\/[^\s<>"'`）)\]}]+/u.exec(line);
    if (!match) continue;
    const url = match[0].replace(/[.,;:!?]+$/u, "");
    const title = line
      .replace(match[0], "")
      .replace(/^[\s*#>\-–—\d.)]+/u, "")
      .trim();
    if (
      add({
        url,
        ...(title ? { title } : {}),
        retrievedAt,
        excerpt: line.trim(),
      })
    ) {
      break;
    }
  }
  return sources;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
