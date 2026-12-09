import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("语言包白名单保留 Windows 所需的 en-US 与 zh-CN", async () => {
  vi.stubEnv("ZCODE_TARGET_OS", "win32");
  const { default: config } = await import("../electron-builder.config.js");

  expect(config.electronLanguages).toEqual(["en-US", "zh-CN"]);
});
