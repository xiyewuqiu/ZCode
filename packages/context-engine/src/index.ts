import type { ContextEngine, ContextEngineOptions } from "./contract.js";
import { ContextIndexer } from "./indexer.js";

export * from "./contract.js";
export { ContextIndexer } from "./indexer.js";
export { CONTEXT_INDEX_CACHE_FILE, CONTEXT_INDEX_CACHE_VERSION } from "./cache.js";
export { LINEAGE_CACHE_FILE, LINEAGE_CACHE_VERSION } from "./lineage/cache.js";

/**
 * 创建独立的 Context Engine 实例。
 * 每个实例可服务多个 workspace（按 workspacePath 隔离内存索引），
 * cacheDir 由调用方按 workspace 隔离。
 */
export function createContextEngine(options: ContextEngineOptions = {}): ContextEngine {
  return new ContextIndexer(options);
}
