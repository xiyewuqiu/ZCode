import { z } from "zod";
import { getCommunityUrlFromConfigs, getFeedbackUrlFromConfig } from "./remoteAppConfig.js";

const helpConfigSchema = z.object({
  community_urls: z
    .object({
      "zh-CN": z.string().optional().catch(undefined),
      "en-US": z.string().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  feedback_url: z.string().optional().catch(undefined),
  feedback_use_external_form: z.boolean().optional().catch(undefined),
});
export type HelpAppConfig = z.infer<typeof helpConfigSchema>;

/**
 * 官方 `/api/v1/client/configs` 帮助配置入口已下线；保留函数签名，返回空 URL。
 * 调用方应把空串视为「无远端帮助配置」，不要发起请求。
 */
export function buildHelpAppConfigUrl(
  _endpoint: string,
  _version: string,
  _platform?: string,
): string {
  return "";
}

export function resolveHelpAppConfig(remote: unknown, local: unknown): HelpAppConfig {
  const remoteConfig = helpConfigSchema.safeParse(remote).data;
  const localConfig = helpConfigSchema.safeParse(local).data;
  return {
    community_urls: {
      "zh-CN": getCommunityUrlFromConfigs(remoteConfig, localConfig, "zh-CN"),
      "en-US": getCommunityUrlFromConfigs(remoteConfig, localConfig, "en-US"),
    },
    feedback_url: getFeedbackUrlFromConfig(remoteConfig) ?? getFeedbackUrlFromConfig(localConfig),
    // false 是远端明确配置，不能按 truthy 判断后回退到本地 true。
    feedback_use_external_form:
      remoteConfig?.feedback_use_external_form ?? localConfig?.feedback_use_external_form ?? false,
  };
}

/**
 * 只保留内存读取面：不接收 fetch、不设置缓存或超时，永远返回本地空配置。
 * 官方远端帮助/反馈配置不再拉取。
 */
export function createHelpAppConfigReader(
  _options: {
    fetchImpl?: typeof fetch;
    now?: () => number;
  } = {},
) {
  return async (
    _url: string,
    _headers?: RequestInit["headers"],
  ): Promise<HelpAppConfig> => resolveHelpAppConfig(undefined, undefined);
}
