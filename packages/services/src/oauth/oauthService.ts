import { Emitter } from "@zcode/rpc";
import type {
  OAuthAccountAvailability,
  OAuthCachedSessionRestoreResult,
  OAuthCallbackResult,
  OAuthProviderId,
  OAuthProviderMeta,
  OAuthSessionState,
  OAuthStartResponse,
  OAuthWebsiteSession,
  UserInfo,
} from "@zcode/shared";
import type { ICredentialService } from "../credential/credential.js";
import type { IOAuthService } from "./oauth.js";

export interface OAuthServiceDependencies {
  apiClient?: unknown;
  captureCredentialGuard?: () => unknown;
  env?: NodeJS.ProcessEnv;
  onProviderLogout?: (provider: OAuthProviderId) => void | Promise<void>;
  [key: string]: unknown;
}

const OAUTH_DISABLED = "Official account OAuth is disabled";

const emptyAvailability = (): OAuthAccountAvailability => ({
  loginProvider: null,
  userId: null,
  sessionRevision: null,
  families: [],
});

/**
 * 官方账号 OAuth（Z.ai / BigModel 登录、token 交换、profile 补全）已整体下线。
 * 本地设置、模型 Provider 与 API Key 配置不依赖该服务。
 * 保留 IOAuthService 形状：providers 列表为空，所有远端流程直接拒绝，restore 返回未登录。
 */
export class OAuthService implements IOAuthService {
  readonly onDidChangeSession: IOAuthService["onDidChangeSession"];
  private readonly emitter = new Emitter<OAuthSessionState>();

  constructor(
    _credentialService: ICredentialService,
    _dependencies: OAuthServiceDependencies = {},
  ) {
    this.onDidChangeSession = this.emitter.event;
  }

  async getProviders(): Promise<OAuthProviderMeta[]> {
    return [];
  }

  async getActiveProvider(): Promise<OAuthProviderId | null> {
    return null;
  }

  async getAccountAvailability(): Promise<OAuthAccountAvailability> {
    return emptyAvailability();
  }

  async getWebsiteSession(): Promise<OAuthWebsiteSession | null> {
    return null;
  }

  async refreshAccountProfile(): Promise<OAuthAccountAvailability> {
    return emptyAvailability();
  }

  async restoreCachedSession(): Promise<UserInfo | null> {
    return null;
  }

  async restoreCachedSessionState(): Promise<OAuthCachedSessionRestoreResult> {
    return { status: "signed-out" };
  }

  async restoreSession(): Promise<UserInfo | null> {
    return null;
  }

  async startOAuth(): Promise<OAuthStartResponse> {
    throw new Error(OAUTH_DISABLED);
  }

  async startOAuthWithPolling(): Promise<OAuthStartResponse> {
    throw new Error(OAUTH_DISABLED);
  }

  async pollPendingOAuth(): Promise<OAuthCallbackResult | null> {
    return null;
  }

  async handleCallback(_url: string): Promise<OAuthCallbackResult | null> {
    return null;
  }

  async refreshToken(): Promise<void> {
    throw new Error(OAUTH_DISABLED);
  }

  async logout(_provider?: OAuthProviderId): Promise<void> {}

  async logoutAll(): Promise<void> {}

  async cancelPending(): Promise<void> {}

  /** 401 自动退出已关闭：不读取凭据、不广播会话变化。 */
  async logoutIfCurrentCredentialRequest(
    _input: string | URL,
    _headers: Headers,
  ): Promise<boolean> {
    return false;
  }
}

export function createOAuthService(
  credentialService: ICredentialService,
  dependencies: Omit<OAuthServiceDependencies, "adapters"> = {},
): OAuthService {
  return new OAuthService(credentialService, dependencies);
}
