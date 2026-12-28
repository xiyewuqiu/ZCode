import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  detectLocale,
  getZCodeCopy,
  isUiLocale,
  resolveLocale,
  SUPPORTED_LOCALES,
  type ZCodeCopy,
} from "../src/index.js";
import { enUS } from "../src/locales/en-US.js";
import { zhCN } from "../src/locales/zh-CN.js";

// 修复原因（2026-12-28）：两端同时漏键仍能通过同构比较，帮助渲染又会回退到命令摘要。
// 独立列出必备键，直接检查原始语言包；不限制新增命令，也不反向依赖 CLI。
const REQUIRED_SLASH_COMMAND_NAMES = [
  "help",
  "login",
  "logout",
  "compact",
  "init",
  "expert",
  "effort",
  "dwf",
  "fork",
  "locale",
  "mcp",
  "plugins",
  "mode",
  "model",
  "new",
  "resume",
  "rewind",
  "skill",
  "goal",
  "workflow",
  "enhance",
] as const;

describe("i18n catalog", () => {
  it.each([
    { locale: "en-US", catalog: enUS },
    { locale: "zh-CN", catalog: zhCN },
  ])("provides localized slash summaries in the raw $locale catalog", ({ locale, catalog }) => {
    const summaries = catalog.cli.slashCommandSummaries;
    expect(catalog.locale).toBe(locale);
    expect(getZCodeCopy(locale).cli.slashCommandSummaries).toStrictEqual(summaries);

    for (const name of REQUIRED_SLASH_COMMAND_NAMES) {
      const path = `${locale}.cli.slashCommandSummaries.${name}`;
      const summary = summaries?.[name];
      expect(summary, path).toBeTypeOf("string");
      expect(summary, path).toMatch(/\S/u);
      if (locale === "zh-CN") {
        expect(summary, path).not.toBe(enUS.cli.slashCommandSummaries?.[name]);
      }
    }
  });

  it("resolves supported, auto, and unknown locale values deterministically", () => {
    expect(DEFAULT_LOCALE).toBe("en-US");
    expect(resolveLocale("zh-CN")).toBe("zh-CN");
    expect(resolveLocale("auto", "zh_Hans_CN")).toBe("zh-CN");
    expect(resolveLocale("auto", "en-GB")).toBe("en-US");
    expect(resolveLocale("fr-FR")).toBe("en-US");
    expect(getZCodeCopy("auto", "zh_CN.UTF-8").locale).toBe("zh-CN");
  });

  it("detects supported locales from adapter-provided OS hints", () => {
    expect(detectLocale({ env: { LC_ALL: "zh_CN.UTF-8" } })).toBe("zh-CN");
    expect(detectLocale({ env: { LC_ALL: "C.UTF-8", LC_MESSAGES: "en_GB.UTF-8" } })).toBe("en-US");
    expect(detectLocale({ env: { LANG: "fr_FR.UTF-8" }, intlLocale: "zh-Hans-CN" })).toBe("zh-CN");
    expect(detectLocale({ env: { LANGUAGE: "fr:zh_CN:en_US" } })).toBe("zh-CN");
    expect(detectLocale({ env: { LANG: "POSIX" }, intlLocale: "fr-FR" })).toBeUndefined();
  });

  it("validates UI locale config strings", () => {
    expect(isUiLocale("auto")).toBe(true);
    expect(isUiLocale("en-US")).toBe(true);
    expect(isUiLocale("zh-CN")).toBe(true);
    expect(isUiLocale("fr-FR")).toBe(false);
  });

  it("keeps all locale catalogs shape-compatible", () => {
    const [firstLocale, ...rest] = SUPPORTED_LOCALES;
    const baseShape = catalogShape(getZCodeCopy(firstLocale));

    for (const locale of rest) {
      expect(catalogShape(getZCodeCopy(locale))).toEqual(baseShape);
    }
  });
});

function catalogShape(value: unknown): unknown {
  if (typeof value === "function") return "function";
  if (Array.isArray(value)) return value.map(catalogShape);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        catalogShape(item),
      ]),
    );
  }
  return typeof value;
}

void ({} satisfies Partial<ZCodeCopy>);
