import type { Locale } from "@zcode/shared";
import zhCN from "./locales/zh-CN.js";
import enUS from "./locales/en-US.js";

type LocaleMessages = Record<string, string>;
type ExtraLocale = Exclude<Locale, "zh-CN" | "en-US">;

const EXTRA_LOCALE_LOADERS: Record<ExtraLocale, () => Promise<{ default: LocaleMessages }>> = {
  "ja-JP": () => import("./locales/ja-JP.js"),
  "ko-KR": () => import("./locales/ko-KR.js"),
  "es-ES": () => import("./locales/es-ES.js"),
  "pt-BR": () => import("./locales/pt-BR.js"),
  "ru-RU": () => import("./locales/ru-RU.js"),
  "id-ID": () => import("./locales/id-ID.js"),
  "hi-IN": () => import("./locales/hi-IN.js"),
  "tr-TR": () => import("./locales/tr-TR.js"),
};

/**
 * 仅将中英两套基础文案保留在同步首屏包内，其余语言按需动态分包加载。
 * 中英以外的文案表缺失 key 时统一回退到 en-US，避免界面露出原始 key。
 */
const loadedLocaleMessages: Partial<Record<Locale, LocaleMessages>> = {
  "zh-CN": zhCN,
  "en-US": enUS,
};

const inFlightLocaleLoads = new Map<Locale, Promise<LocaleMessages>>();

export function isLocaleMessagesLoaded(locale: Locale): boolean {
  return loadedLocaleMessages[locale] !== undefined;
}

export function getLoadedLocaleMessages(locale: Locale): LocaleMessages {
  return loadedLocaleMessages[locale] ?? enUS;
}

export function loadLocaleMessages(locale: Locale): Promise<LocaleMessages> {
  const existing = loadedLocaleMessages[locale];
  if (existing) {
    return Promise.resolve(existing);
  }
  const pending = inFlightLocaleLoads.get(locale);
  if (pending) {
    return pending;
  }

  const loader = EXTRA_LOCALE_LOADERS[locale as ExtraLocale];
  if (!loader) {
    return Promise.resolve(enUS);
  }

  const promise = loader()
    .then((mod) => {
      const merged: LocaleMessages = { ...enUS, ...mod.default };
      loadedLocaleMessages[locale] = merged;
      return merged;
    })
    .finally(() => {
      inFlightLocaleLoads.delete(locale);
    });
  inFlightLocaleLoads.set(locale, promise);
  return promise;
}
