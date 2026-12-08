import type { OAuthAccountMaterial } from "#src/oauth/repo/oauthCredentialRepo.js";
import type { ICredentialService } from "../credential/credential.js";

type CredentialReader = Pick<ICredentialService, "load">;

/**
 * 官方 Z.ai / BigModel 账号业务请求（OAuth profile、customerInfo、订阅、支付）已下线，
 * Host 不再识别或校验这些请求的 401，也不再触发关联账号退出。
 * 保留导出签名供 node.ts 组装，全部返回 false / null。
 */
export async function isOAuthBusinessRequest(_options: {
  input: string | URL;
  credentialService?: CredentialReader;
  env?: NodeJS.ProcessEnv;
  provider?: string | null;
}): Promise<boolean> {
  return false;
}

export async function resolveOAuthBusinessCredentialValidationRequest(_options: {
  input: string | URL;
  headers: Headers;
  credentialService: CredentialReader;
  env?: NodeJS.ProcessEnv;
}): Promise<{ url: string; authorization: string; emptyBodyMeansInvalid: boolean } | null> {
  return null;
}

export async function isCurrentOAuthBusinessCredentialRequest(_options: {
  input: string | URL;
  headers: Headers;
  credentialService: CredentialReader;
  env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  return false;
}

export async function resolveAssociatedOAuthCredentialRequest(_options: {
  input: string | URL;
  headers: Headers;
  loadMaterial: () => Promise<OAuthAccountMaterial | null>;
  env?: NodeJS.ProcessEnv;
}): Promise<OAuthAccountMaterial | null> {
  return null;
}

export async function isCurrentOAuthCredentialRequest(_options: {
  input: string | URL;
  headers: Headers;
  credentialService: CredentialReader;
  env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  return false;
}
