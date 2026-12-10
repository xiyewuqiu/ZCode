import { createMcpTransportFetch } from "@zcode/adapters";
import { createHttpEmbeddingProvider, createHttpRerankProvider } from "@zcode/context-engine";
import { configureContextEngineRetrieval } from "@zcode/core";
import { zcodeWorkspaceUpdateContextRetrievalConfigParamsSchema } from "@zcode/shared";
import { parseParams, type ZCodeProtocolAgentServerContext } from "../server-types.js";

/**
 * 接收 Host 下发的语义向量（Embedding）、Cross-Encoder Rerank 与代理网络配置，
 * 同步注入当前 CLI 进程内已创建及后续按需创建的所有 workspace ContextEngine。
 */
export async function updateContextRetrievalConfig(
  _context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeWorkspaceUpdateContextRetrievalConfigParamsSchema, rawParams);
  const fetchImpl =
    params.httpProxy || params.noProxy || params.caCertPath
      ? createMcpTransportFetch({
          env: process.env,
          network: {
            ...(params.httpProxy ? { httpProxy: params.httpProxy } : {}),
            ...(params.noProxy ? { noProxy: params.noProxy } : {}),
            ...(params.caCertPath ? { caCertFile: params.caCertPath } : {}),
          },
        })
      : undefined;

  const networkOptions = fetchImpl ? { fetch: fetchImpl } : undefined;
  const embeddingProvider = params.embedding
    ? createHttpEmbeddingProvider(
        {
          enabled: params.embedding.enabled,
          provider: params.embedding.provider,
          baseUrl: params.embedding.baseUrl,
          model: params.embedding.model,
          ...(params.embedding.dimensions !== undefined
            ? { dimensions: params.embedding.dimensions }
            : {}),
          ...(params.embedding.contextualSummaries !== undefined
            ? { contextualSummaries: params.embedding.contextualSummaries }
            : {}),
        },
        params.embedding.apiKey,
        networkOptions,
      )
    : null;
  const rerankProvider = params.rerank
    ? createHttpRerankProvider(
        {
          enabled: params.rerank.enabled,
          baseUrl: params.rerank.baseUrl,
          model: params.rerank.model,
          ...(params.rerank.topN !== undefined ? { topN: params.rerank.topN } : {}),
          ...(params.rerank.useEmbeddingApiKey !== undefined
            ? { useEmbeddingApiKey: params.rerank.useEmbeddingApiKey }
            : {}),
        },
        params.rerank.apiKey,
        networkOptions,
      )
    : null;

  configureContextEngineRetrieval({
    embeddingProvider,
    rerankProvider,
    contextualSummariesEnabled: params.embedding?.contextualSummaries !== false,
  });

  return {
    workspace: params.workspace,
    vectorEnabled: Boolean(embeddingProvider),
    rerankEnabled: Boolean(rerankProvider),
  };
}
