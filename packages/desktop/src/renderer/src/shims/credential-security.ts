/**
 * `@zcode/shared/credential-security` 在 renderer 中的显式失败垫片。
 *
 * 该模块实现凭据文件的加解密与文件锁，内部 import `../node/privateFilePersistence.js`
 * （AsyncLocalStorage + fs），一旦进入浏览器包，模块初始化即抛
 * `AsyncLocalStorage is not a constructor`，整棵 React 树挂载前崩掉（白屏）。
 *
 * Renderer 只通过 RPC 访问凭据服务；误调时给出明确错误。
 */
function unavailable(name: string): () => never {
  return () => {
    throw new Error(`${name} is not available in the renderer`);
  };
}

export const createSystemCredentialCipher = unavailable("createSystemCredentialCipher");
export const createServerCredentialCipher = unavailable("createServerCredentialCipher");
export const createLegacyCredentialCipher = unavailable("createLegacyCredentialCipher");
export const createCredentialCipherBridge = unavailable("createCredentialCipherBridge");
export const prepareServerCredentialFile = unavailable("prepareServerCredentialFile");
export const prepareServerCredentialStorage = unavailable("prepareServerCredentialStorage");
export const readAssignedCredentialsFile = unavailable("readAssignedCredentialsFile");
export const ZCODE_CREDENTIALS_FILE_ENV = "ZCODE_CREDENTIALS_FILE";
export type CredentialCipher = unknown;
