import { ProjectAccessTokenClient, type ApiClient } from "@zcode/shared";
import type { ICredentialService } from "#src/credential/credential.js";

/**
 * 官方项目访问令牌签发已下线，ProjectAccessTokenClient.resolve 直接拒绝。
 * 保留工厂签名，不再装配 HTTP request 闭包或重试/恢复观察器。
 */
export function createAccountProjectTokenClient(
  _apiClient: ApiClient,
  _credentialService: Pick<ICredentialService, "load" | "save" | "delete">,
): ProjectAccessTokenClient {
  return new ProjectAccessTokenClient();
}
