/**
 * Context Engine 基础端点契约。
 *
 * 这是无反向依赖的叶子契约：`contract.ts` 对外重导出它，索引管理契约也只从这里组合
 * `IndexService`，避免公开路由重导出与索引能力契约互相回导。
 */
import type {
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
  ContextRerankSettings,
  ContextRerankTestResult,
} from "@zcode/shared";

export interface ContextServicePort {
  testEmbeddingConnection?(
    settings: ContextEmbeddingSettings,
    apiKey?: string,
  ): Promise<ContextEmbeddingTestResult>;
  testRerankConnection?(
    settings: ContextRerankSettings,
    apiKey?: string,
  ): Promise<ContextRerankTestResult>;
}
