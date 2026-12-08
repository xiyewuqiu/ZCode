import type {
  ProviderFamilyConnectionSelectionSettings,
  ProviderFamilyDomain,
} from "@zcode/shared";

/**
 * 官方 Coding Plan 订阅/额度接口已下线。可用性校验不再请求任何账号或订阅接口，
 * 统一按「未连接」返回，让 UI 关闭官方账号 Provider 的自动探测与补全。
 *
 * 这里保留导出类型与函数签名，调用方（accountProviderConnectionResolver）无需改动。
 */
export type CodingPlanUnavailableReason =
  | "coding_plan_not_authenticated"
  | "coding_plan_not_connected"
  | "coding_plan_auth_failed"
  | "coding_plan_not_entitled";

export type CodingPlanAvailabilityResult =
  | { kind: "available"; models?: readonly string[] }
  | { kind: "pending"; effectiveAt: number; models: readonly string[] }
  | { kind: "unavailable"; reason: CodingPlanUnavailableReason }
  | { kind: "unknown" };

export interface CodingPlanAvailabilityProvider {
  readonly providerId: string;
  readonly family: ProviderFamilyDomain;
  readonly planKind: "start-plan" | "individual-coding-plan" | "team-coding-plan";
  readonly apiKey?: string | null;
}

interface CodingPlanAvailabilityContext {
  providerFamilyConnectionSelections?: ProviderFamilyConnectionSelectionSettings;
}

const NOT_CONNECTED: CodingPlanAvailabilityResult = {
  kind: "unavailable",
  reason: "coding_plan_not_connected",
};

export async function validateCodingPlanProviderAvailability(
  _provider: CodingPlanAvailabilityProvider,
  _context: CodingPlanAvailabilityContext,
): Promise<CodingPlanAvailabilityResult> {
  return NOT_CONNECTED;
}

function unavailableProviders(
  providers: readonly CodingPlanAvailabilityProvider[],
): Partial<Record<string, CodingPlanAvailabilityResult>> {
  return Object.fromEntries(providers.map((provider) => [provider.providerId, NOT_CONNECTED]));
}

export async function validateZaiAccountProviderAvailability(
  providers: readonly CodingPlanAvailabilityProvider[],
  _context: CodingPlanAvailabilityContext,
): Promise<Partial<Record<string, CodingPlanAvailabilityResult>>> {
  return unavailableProviders(providers);
}

export async function validateBigModelAccountProviderAvailability(
  providers: readonly CodingPlanAvailabilityProvider[],
  _context: CodingPlanAvailabilityContext,
): Promise<Partial<Record<string, CodingPlanAvailabilityResult>>> {
  return unavailableProviders(providers);
}
