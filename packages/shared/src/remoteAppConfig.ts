import type { Locale } from "./protocol.js";
import { toZhOrEnLocale } from "./locale.js";

interface RemoteAppConfigLike {
  feedback_url?: unknown;
  feedback_api_base?: unknown;
  feedback_use_external_form?: unknown;
  community_urls?: unknown;
  forceUpdate?: unknown;
}

type LocaleUrlMap = Partial<Record<Locale, string>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null;
}

/**
 * 官方反馈与社群渠道已下线：即使本地/远端配置里仍有 URL 也不再读取。
 * 保留导出签名供 Desktop/Web 编译，返回禁用值。
 */
export function getFeedbackUrlFromConfig(_config: unknown): undefined {
  return undefined;
}

export function getFeedbackApiBaseFromConfig(_config: unknown): undefined {
  return undefined;
}

export function getFeedbackUseExternalFormFromConfig(_config: unknown): false {
  return false;
}

export function getCommunityUrlsFromConfig(_config: unknown): LocaleUrlMap {
  return {};
}

export function getCommunityUrlFromConfig(config: unknown, locale: Locale): string | undefined {
  const communityUrls = getCommunityUrlsFromConfig(config);
  // 社群只配置中英两套；非中文界面语言走英文渠道。
  return communityUrls[toZhOrEnLocale(locale)];
}

export function getCommunityUrlFromConfigs(
  remoteConfig: unknown,
  localConfig: unknown,
  locale: Locale,
): string | undefined {
  const remoteUrls = getCommunityUrlsFromConfig(remoteConfig);
  const localUrls = getCommunityUrlsFromConfig(localConfig);

  // 社群渠道具有语言边界。只允许远端覆盖同语言的内置入口，
  // 对应语言缺失时保持隐藏，避免中文和英文用户被导向错误渠道。
  // 社群只配置中英两套；ja-JP/ru-RU/ko-KR 等非中文界面语言走英文渠道。
  const urlLocale = toZhOrEnLocale(locale);
  return remoteUrls[urlLocale] ?? localUrls[urlLocale];
}

export function getForceUpdateMinimalVersionFromConfig(config: unknown): string | undefined {
  if (!isRecord(config)) {
    return undefined;
  }

  const forceUpdate = (config as RemoteAppConfigLike).forceUpdate;
  if (!isRecord(forceUpdate)) {
    return undefined;
  }

  const minimalVersion = forceUpdate.minimalVersion;
  return typeof minimalVersion === "string" && minimalVersion.trim() !== ""
    ? minimalVersion.trim()
    : undefined;
}
