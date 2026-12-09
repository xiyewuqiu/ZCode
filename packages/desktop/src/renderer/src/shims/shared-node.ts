/**
 * `@zcode/shared/node` 在 renderer 中的显式失败垫片。
 *
 * 该子路径只允许 Host/Main/CLI 使用；它带进 `node:fs`、`node:crypto`、
 * `node:async_hooks`（AsyncLocalStorage）等内建模块。一旦被 renderer 的依赖图命中，
 * 浏览器会在模块初始化阶段抛 `AsyncLocalStorage is not a constructor`，
 * 整棵 React 树在挂载前崩掉（白屏）。
 *
 * 这里把能力显式声明为不可用：renderer 只通过 RPC 使用服务，不执行本地文件/锁操作，
 * 误用时得到清晰错误而不是一个被吞掉的 undefined。
 */
function unavailable(name: string): () => never {
  return () => {
    throw new Error(`${name} is not available in the renderer`);
  };
}

export const resolveServerOsUser = unavailable("resolveServerOsUser");
export const discoverWindowsGitBash = unavailable("discoverWindowsGitBash");
export const acquireFileLock = unavailable("acquireFileLock");
export const createNodeNetworkCapture = unavailable("createNodeNetworkCapture");
export const withoutNetworkCapture = unavailable("withoutNetworkCapture");
export const getGenUiOutputDirectory = unavailable("getGenUiOutputDirectory");
export const scanOfficialPluginCacheRoots = unavailable("scanOfficialPluginCacheRoots");
export const migrateUserSubagentMarkdown = unavailable("migrateUserSubagentMarkdown");
export const migrateSubagentStateFile = unavailable("migrateSubagentStateFile");
export const atomicWritePrivateTextFile = unavailable("atomicWritePrivateTextFile");
export const backupCorruptFile = unavailable("backupCorruptFile");
export const withFileLock = unavailable("withFileLock");
export const withCredentialFileRead = unavailable("withCredentialFileRead");
export const withCredentialFileMutation = unavailable("withCredentialFileMutation");
export const withCredentialGeneration = unavailable("withCredentialGeneration");
export const captureCredentialFileGuard = unavailable("captureCredentialFileGuard");
export const createNodeSelfResourceSampler = unavailable("createNodeSelfResourceSampler");

export const GEN_UI_OUTPUT_DIRECTORY = "";
export const GEN_UI_OUTPUT_ROOT_ENV = "";
