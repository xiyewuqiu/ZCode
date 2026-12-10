import { describe, expect, it } from "vitest";
import type { McpPort, McpServerToolSnapshot, McpToolCallResult } from "@zcode/contracts";
import type { PromptEnhanceExternalEvidenceInput } from "@zcode/shared";
import {
  createMcpExternalEvidenceProvider,
  McpExternalEvidenceError,
} from "../src/mcp/external-evidence/index.js";

function connectedSnapshot(
  tools: NonNullable<McpServerToolSnapshot["tools"]> = [
    {
      serverName: "demo",
      toolName: "search",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    },
  ],
): Record<string, McpServerToolSnapshot> {
  return {
    demo: {
      status: {
        status: "connected",
        transport: "stdio",
        toolCount: tools.length,
        updatedAt: "2026-12-10T00:00:00Z",
      },
      tools,
    },
  };
}

function retrievalInput(): PromptEnhanceExternalEvidenceInput {
  return {
    workspacePath: "/workspace",
    request: {
      requestId: "req-mcp-adapter",
      workspacePath: "/workspace",
      draft: "upstream guidance",
      externalRetrieval: { enabled: true },
    },
    signal: new AbortController().signal,
  };
}

function fakePort(
  callTool: McpPort["callTool"],
  snapshot: Record<string, McpServerToolSnapshot> = connectedSnapshot(),
): Pick<McpPort, "callTool" | "getToolSnapshot"> {
  return {
    getToolSnapshot: () => snapshot,
    callTool,
  };
}

describe("MCP external evidence provider", () => {
  it("calls only the explicitly selected read-only tool and parses text results", async () => {
    const calls: Array<{
      request: Parameters<McpPort["callTool"]>[0];
      options: Parameters<McpPort["callTool"]>[1];
    }> = [];
    const port = fakePort(async (request, options) => {
      calls.push({ request, options });
      return {
        content: [
          {
            type: "text",
            text: "- Result A https://example.com/a\n- Result B https://example.com/b",
          },
        ],
      };
    });
    const provider = createMcpExternalEvidenceProvider({
      mcp: port,
      serverName: "demo",
      toolName: "search",
    });

    const sources = await provider.retrieve(retrievalInput());

    expect(sources.map((source) => source.url)).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
    expect(sources[0]?.title).toBe("Result A");
    expect(sources[0]?.excerpt).toContain("https://example.com/a");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request).toMatchObject({
      serverName: "demo",
      toolName: "search",
      arguments: { query: "upstream guidance" },
    });
    expect(calls[0]?.options?.signal).toBeDefined();
  });

  it("refuses a tool that is not marked read-only", async () => {
    const port = fakePort(
      async () => ({ content: [] }),
      connectedSnapshot([
        {
          serverName: "demo",
          toolName: "search",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: false },
        },
      ]),
    );
    const provider = createMcpExternalEvidenceProvider({
      mcp: port,
      serverName: "demo",
      toolName: "search",
    });

    await expect(provider.retrieve(retrievalInput())).rejects.toMatchObject({
      code: "external_evidence_mcp_tool_not_read_only",
    });
  });

  it("refuses unavailable servers, missing tools, and in-band tool errors", async () => {
    const unavailable = createMcpExternalEvidenceProvider({
      mcp: fakePort(async () => ({ content: [] }), {}),
      serverName: "demo",
      toolName: "search",
    });
    await expect(unavailable.retrieve(retrievalInput())).rejects.toMatchObject({
      code: "external_evidence_mcp_unavailable",
    });

    const missingTool = createMcpExternalEvidenceProvider({
      mcp: fakePort(async () => ({ content: [] }), connectedSnapshot([])),
      serverName: "demo",
      toolName: "search",
    });
    await expect(missingTool.retrieve(retrievalInput())).rejects.toMatchObject({
      code: "external_evidence_mcp_tool_missing",
    });

    const inBandError = createMcpExternalEvidenceProvider({
      mcp: fakePort(async () => ({ content: [], isError: true })),
      serverName: "demo",
      toolName: "search",
    });
    await expect(inBandError.retrieve(retrievalInput())).rejects.toBeInstanceOf(
      McpExternalEvidenceError,
    );
    await expect(inBandError.retrieve(retrievalInput())).rejects.toMatchObject({
      code: "external_evidence_mcp_tool_error",
    });
  });

  it("parses structured results and honors maxResults", async () => {
    const result: McpToolCallResult = {
      content: [],
      structuredContent: {
        results: [
          { url: "https://example.com/a", title: "A", excerpt: "first" },
          { url: "https://example.com/b", title: "B", excerpt: "second" },
        ],
      },
    };
    const provider = createMcpExternalEvidenceProvider({
      mcp: fakePort(async () => result),
      serverName: "demo",
      toolName: "search",
      maxResults: 1,
    });

    const sources = await provider.retrieve(retrievalInput());

    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      url: "https://example.com/a",
      title: "A",
      excerpt: "first",
    });
  });

  it("passes the abort signal, timeout, and custom arguments to callTool", async () => {
    const signal = new AbortController().signal;
    let captured: {
      request?: Parameters<McpPort["callTool"]>[0];
      options?: Parameters<McpPort["callTool"]>[1];
    } = {};
    const port = fakePort(async (request, options) => {
      captured = { request, options };
      return { content: [] };
    });
    const provider = createMcpExternalEvidenceProvider({
      mcp: port,
      serverName: "demo",
      toolName: "search",
      timeoutMs: 123,
      buildArguments: () => ({ q: "custom", limit: 2 }),
    });

    await provider.retrieve({ ...retrievalInput(), signal });

    expect(captured.request?.arguments).toEqual({ q: "custom", limit: 2 });
    expect(captured.options?.signal).toBe(signal);
    expect(captured.options?.timeoutMs).toBe(123);
  });
});
