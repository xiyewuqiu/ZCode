/**
 * 官方账号项目访问令牌（/api/biz/customer/getCustomerInfo、project api_keys）已下线。
 * 保留类型与类符号供 adapters/services 编译；任何 resolve 都直接拒绝，不再发起网络请求。
 */
export interface ProjectAccessTokenInput {
  readonly rejectedProjectTokenFingerprint?: string;
  readonly origin: string;
  readonly family: "bigmodel" | "zai";
  readonly loginToken: string;
  readonly accountId: string;
  /** 保留各调用端既有项目选择；CLI 默认项目不排除团队类型。 */
  readonly personalProjectSelection?: "non-team" | "default";
  readonly team?: {
    readonly organizationId: string;
    readonly projectId: string;
  };
}

export interface ProjectAccessTokenMaterial {
  readonly token: string;
  readonly apiKeyId: string;
  readonly organizationId: string;
  readonly projectId: string;
}

export const OFFICIAL_PROJECT_ACCESS_TOKENS_DISABLED =
  "Official project access tokens are disabled";

export class ProjectAccessTokenClient {
  constructor(_options: unknown = {}) {}

  clear(): void {}

  async resolve(_input: ProjectAccessTokenInput): Promise<ProjectAccessTokenMaterial> {
    throw new Error(OFFICIAL_PROJECT_ACCESS_TOKENS_DISABLED);
  }
}
