import type { ContextEngine, ContextEngineOptions } from "./contract.js";
import { ContextIndexer } from "./indexer.js";

export * from "./contract.js";
export { ContextIndexer } from "./indexer.js";
export { isContextIndexLifecycle, type ContextIndexLifecycle } from "./lifecycle.js";
export {
  CONTEXT_LANGUAGES,
  GRAMMAR_WASM_FILES,
  LANGUAGE_REGISTRY,
  extractorForLanguage,
  type ContextExtractorKey,
  type ContextLanguageDefinition,
  type ContextLanguageTier,
} from "./languages.js";
export { CONTEXT_SQLITE_FILE, CONTEXT_SQLITE_SCHEMA_VERSION } from "./sqliteStore.js";
// 只读仓库画像（创建项目弹窗）复用同一套扫描约定：黑名单目录/文件、.gitignore/.zcodeignore、
// 不跟随符号链接。导出扫描器，Host 侧预览因此不需要另写一套忽略规则。
export {
  scanWorkspace,
  type ScanOptions,
  type ScanResult,
  type ScannedFile,
} from "./scanner.js";
export {
  INDEX_SETTINGS_FILE,
  INDEX_SETTINGS_VERSION,
  copyIndexSettings,
  forgetIndexEntry,
  getIndexEnablementId,
  isIndexEnabled,
  readIndexDeletionTarget,
  readIndexSettings,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
  type IndexSettings,
  type WorkspaceIndexEntry,
} from "./indexRegistry.js";
export {
  createHttpEmbeddingProvider,
  testEmbeddingProviderConnection,
  type HttpProviderNetworkOptions,
} from "./embeddingClient.js";
export { createHttpRerankProvider, testRerankProviderConnection } from "./rerankClient.js";
export * from "./promptEnhancerCore.js";
export { createPromptEnhanceRunner } from "./promptEnhancerRun.js";
export { enhanceWorkspaceFile, isEnhanceWorkspacePath, type PromptEnhanceSlice } from "./promptEnhancerEvidence.js";

/**
 * 创建独立的 Context Engine（v3）实例。
 * 每个实例按 workspacePath 管理独立的 SQLite WAL 存储与增量更新状态。
 * canWrite 是 Host/CLI 注入的内部撤销判据，用于阻止已关闭或删除的索引继续写入。
 * 直接使用内核时无需传入，也不依赖工作区开关注册表。
 */
export function createContextEngine(
  options: ContextEngineOptions = {},
  canWrite?: () => boolean,
): ContextEngine {
  return new ContextIndexer(options, canWrite);
}
