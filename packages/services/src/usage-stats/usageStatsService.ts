import type {
  ApiClient,
  AppUsageRequest,
  AppUsageSnapshot,
  CodingPlanCreditsRequest,
  CodingPlanCreditsSnapshot,
  CodingPlanRegularTpsRequest,
  CodingPlanResetOpportunityRequest,
  CodingPlanResetOpportunityResult,
  CodingPlanResetScopeRequest,
  CodingPlanResetStatusSnapshot,
  CodingPlanResetUseRequest,
  CodingPlanResetUseResult,
  CodingPlanUsageRequest,
  CodingPlanUsageSnapshot,
  UsageEntitlementRequest,
  UsageEntitlementSnapshot,
  UsageStatsRequest,
  UsageStatsSnapshot,
} from "@zcode/shared";
import type { OAuthAccountMaterial } from "#src/oauth/repo/oauthCredentialRepo.js";
import type { IAccountRequestAuthService } from "../model-provider/accountRequestAuthService.js";
import type { IZCodeAgentService } from "../zcode-agent/zcodeAgent.js";
import type { IUsageStatsService } from "./usageStats.js";

interface UsageStatsServiceDependencies {
  apiClient: ApiClient;
  loadOAuthAccountMaterial: (family: "zai" | "bigmodel") => Promise<OAuthAccountMaterial | null>;
  accountRequestAuthService: Pick<
    IAccountRequestAuthService,
    "resolveAccessCurrent" | "resolveCurrent"
  >;
  env?: NodeJS.ProcessEnv;
  /** 官方 Server MCP 额度凭证来源；随上游下线不再读取。 */
  officialMcpCredentialSource?: unknown;
  /** App Usage 经 ZCode Protocol 读取 agent 数据库真实统计。 */
  zcodeAgentService: Pick<IZCodeAgentService, "getAppUsageStats">;
  [key: string]: unknown;
}

const CODING_PLAN_DISABLED = "Official Coding Plan usage services are disabled";

const reject = async (): Promise<never> => {
  throw new Error(CODING_PLAN_DISABLED);
};

/**
 * Coding Plan / 官方 MCP 额度接口已下线：
 * - App Usage 仍走本地 agent 数据库（getAppUsageStats），不受影响；
 * - 官方额度、TPS、重置、Team 订阅查询全部返回禁用快照或明确错误，不再发网络请求。
 */
export function createUsageStatsService(
  dependencies: UsageStatsServiceDependencies,
): IUsageStatsService {
  return {
    async getCodingPlanCredits(
      _request: CodingPlanCreditsRequest,
    ): Promise<CodingPlanCreditsSnapshot> {
      return { generatedAt: Date.now(), balance: null, purchase: null };
    },
    async getAppUsageSnapshot(request: AppUsageRequest): Promise<AppUsageSnapshot> {
      return dependencies.zcodeAgentService.getAppUsageStats({
        range: request.range,
        timeZone: request.timeZone,
      });
    },
    getCodingPlanUsageSnapshot: (
      _request: CodingPlanUsageRequest,
    ): Promise<CodingPlanUsageSnapshot> => reject(),
    getCodingPlanRegularTps: async (
      _request: CodingPlanRegularTpsRequest,
    ): Promise<number | undefined> => undefined,
    async getCodingPlanResetStatus(
      _request: CodingPlanResetScopeRequest,
    ): Promise<CodingPlanResetStatusSnapshot> {
      return {
        availableFiveHourResets: [],
        availableWeekResets: [],
        latestFiveHourResetHistory: null,
        latestWeekResetHistory: null,
        hasUnreadHistory: false,
      };
    },
    async requestCodingPlanResetOpportunity(
      _request: CodingPlanResetOpportunityRequest,
    ): Promise<CodingPlanResetOpportunityResult> {
      return { granted: false, nextTryAt: null };
    },
    useCodingPlanReset: (_request: CodingPlanResetUseRequest): Promise<CodingPlanResetUseResult> =>
      reject(),
    async markCodingPlanResetHistoryRead(_request: CodingPlanResetScopeRequest): Promise<void> {},
    getSnapshot: (_request: UsageStatsRequest): Promise<UsageStatsSnapshot> => reject(),
    async getEntitlementSnapshot(
      _request: UsageEntitlementRequest = {},
    ): Promise<UsageEntitlementSnapshot> {
      return {
        generatedAt: Date.now(),
        authenticated: false,
        unavailableReason: "not_configured",
        provider: null,
        remaining: null,
        subscription: null,
        quota: null,
        mcpQuota: null,
      };
    },
  };
}
