import { z } from "zod";

export const REWARDS_PARTITION = "persist:zcode-rewards";
export const REWARDS_CONTEXT_EVENT = "zcode-rewards-context";
export const rewardsContextSchema = z.object({
  theme: z.enum(["zai-light", "zai-dark"]),
  locale: z.enum(["zh-CN", "en-US"]),
  auth: z.object({
    status: z.enum(["ready", "anonymous"]),
    provider: z.enum(["zai", "zai_cn", "bigmodel"]).nullable(),
    revision: z.number().int().nonnegative(),
  }),
});
export type RewardsContext = z.infer<typeof rewardsContextSchema>;

/**
 * 官方 Rewards 页面已下线：不再信任任何 rewards URL，也不再派生上游 origin。
 * 保留导出符号供 UI/Desktop 编译；返回空值表示入口不可用且不会打开浏览器页面。
 */
export function isTrustedRewardsUrl(
  _value: string,
  _options: { dev?: boolean; e2e?: boolean } = {},
): boolean {
  return false;
}

export function resolveRewardsOrigin(_options: {
  env: "test" | "production";
  dev?: boolean;
  override?: string;
  e2e?: boolean;
}): string {
  return "";
}

export function buildRewardsUrl(
  _origin: string,
  _locale: string,
  _theme: RewardsContext["theme"],
): string {
  return "";
}
