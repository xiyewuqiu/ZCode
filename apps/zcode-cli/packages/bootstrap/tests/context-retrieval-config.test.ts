import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  configureContextEngineRetrieval,
  disposeContextEngines,
  getContextEngine,
  setContextIndexEnabledForWorkspace,
} from "@zcode/core";
import { updateContextRetrievalConfig } from "../src/zcode-protocol/context-retrieval/index.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

const workspace = { workspaceKey: "/w-context-test", workspacePath: "/w-context-test" };

function makeContext(): ZCodeProtocolAgentServerContext {
  return {} as unknown as ZCodeProtocolAgentServerContext;
}

describe("workspace/updateContextRetrievalConfig（Host -> CLI Context Engine 配置下发）", () => {
  it("下发 Embedding、Rerank 与代理参数后实时生效到 CLI ContextEngine，并支持清零禁用", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "zcode-cli-retrieval-"));
    const memoryRoot = join(tempRoot, "memory");
    const wsPath = join(tempRoot, "repo");
    try {
      const enabledResult = await updateContextRetrievalConfig(makeContext(), {
        workspace,
        embedding: {
          enabled: true,
          provider: "openai-compatible",
          baseUrl: "https://api.example.invalid/v1",
          model: "emb-qwen3",
          dimensions: 1024,
          contextualSummaries: true,
          apiKey: "test-api-key",
        },
        rerank: {
          enabled: true,
          baseUrl: "https://api.example.invalid/v1",
          model: "bge-rr-v2-m3",
          topN: 8,
          useEmbeddingApiKey: true,
          apiKey: "test-api-key",
        },
        httpProxy: "http://127.0.0.1:7890",
        noProxy: "localhost,127.0.0.1",
      });

      expect(enabledResult).toEqual({
        workspace,
        vectorEnabled: true,
        rerankEnabled: true,
      });

      // 索引默认关闭（v3 M4）：先显式启用，getContextEngine 才会创建实例。
      await setContextIndexEnabledForWorkspace({ workspaceRoot: wsPath, memoryRoot }, true);
      const engine = getContextEngine({ workspaceRoot: wsPath, memoryRoot });
      expect(engine.getStatus(wsPath).vectorEnabled).toBe(true);
      expect(engine.getStatus(wsPath).rerankEnabled).toBe(true);

      const disabledResult = await updateContextRetrievalConfig(makeContext(), {
        workspace,
        embedding: null,
        rerank: null,
      });
      expect(disabledResult).toEqual({
        workspace,
        vectorEnabled: false,
        rerankEnabled: false,
      });
      expect(engine.getStatus(wsPath).vectorEnabled).toBe(false);
      expect(engine.getStatus(wsPath).rerankEnabled).toBe(false);
    } finally {
      configureContextEngineRetrieval({ embeddingProvider: null, rerankProvider: null });
      await disposeContextEngines();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
