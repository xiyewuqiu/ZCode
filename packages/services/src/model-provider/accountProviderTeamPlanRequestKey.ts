import type {
  ApiClient,
  ProjectAccessTokenMaterial,
  ZCodeAccountAccess,
  ProviderFamilyDomain,
} from "@zcode/shared";
import type { OAuthAccountMaterial } from "#src/oauth/repo/oauthCredentialRepo.js";

interface TeamPlanRequestKeyDependencies {
  readonly apiClient: ApiClient;
  readonly tokenClient?: unknown;
  readonly accountIdentity: string;
  readonly rejectedProjectTokenFingerprint?: string;
  readonly loadOAuthAccountMaterial: (
    family: ProviderFamilyDomain,
  ) => Promise<OAuthAccountMaterial | null>;
  readonly access: Extract<ZCodeAccountAccess, { planKind: "team-coding-plan" }>;
}

/**
 * 官方 Team Plan 项目 API Key 签发接口已下线。保留导出签名，但不再读取账号、
 * 不再请求 customer/project api_keys，直接返回 null 表示没有可注入的运行时 Key。
 */
export async function resolveAccountTeamPlanRuntimeApiKey(
  _params: TeamPlanRequestKeyDependencies,
): Promise<string | null> {
  return null;
}

export async function resolveAccountTeamPlanRuntimeMaterial(
  _params: TeamPlanRequestKeyDependencies,
): Promise<ProjectAccessTokenMaterial | null> {
  return null;
}
