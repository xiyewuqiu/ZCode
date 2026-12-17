import { describe, expect, it } from "vitest";
import { resolveProxyForRequest, resolveProxyUrlForRequest } from "../src/network/http-config.js";

/**
 * 供应商级出口策略（providerConfig.proxyMode）的语义契约。
 *
 * 三态只决定「用不用代理」，不改代理地址来源：地址永远来自全局
 * ConfigKey.HttpProxy 或用户环境变量。
 *
 * - inherit（缺省）：完全等同该字段出现前的行为，供老配置零迁移。
 * - proxy：跳过 NO_PROXY 判定，强制用显式代理地址。
 * - direct：无条件不代理。
 */

const PROXY = "http://127.0.0.1:7890";
/** 代理地址经 normalizeProxyUrl 规范化后会补上根路径尾斜杠，这是既有行为。 */
const PROXY_NORMALIZED = "http://127.0.0.1:7890/";
const TARGET = "https://api.example.com/v1/messages";

describe("proxyMode: inherit", () => {
  it("未设置时与原行为一致：有显式代理就用代理", () => {
    expect(resolveProxyUrlForRequest(TARGET, { httpProxy: PROXY })).toBe(PROXY_NORMALIZED);
  });

  it("未设置时命中 NO_PROXY 仍然直连", () => {
    expect(
      resolveProxyUrlForRequest(TARGET, { httpProxy: PROXY, noProxy: "example.com" }),
    ).toBeUndefined();
  });

  it("显式 inherit 与未设置等价", () => {
    const options = { httpProxy: PROXY, noProxy: "example.com" };
    expect(resolveProxyUrlForRequest(TARGET, { ...options, proxyMode: "inherit" })).toBe(
      resolveProxyUrlForRequest(TARGET, options),
    );
  });
});

describe("proxyMode: proxy", () => {
  it("忽略 NO_PROXY 强制走显式代理", () => {
    const resolution = resolveProxyForRequest(TARGET, {
      httpProxy: PROXY,
      noProxy: "example.com",
      proxyMode: "proxy",
    });
    expect(resolution.proxyUrl).toBe(PROXY_NORMALIZED);
    expect(resolution.noProxyMatched).toBe(false);
    expect(resolution.proxySource).toBe("provider.proxyMode");
  });

  it("没有配置全局代理时退回默认解析，不静默变成直连", () => {
    // 「强制代理」但压根没有代理地址可强制，此时应保持既有判定，
    // 而不是把请求悄悄放行成直连。
    const resolution = resolveProxyForRequest(TARGET, { proxyMode: "proxy" });
    expect(resolution.proxyUrl).toBeUndefined();
  });
});

describe("proxyMode: direct", () => {
  it("即使配了代理也不代理", () => {
    expect(
      resolveProxyUrlForRequest(TARGET, { httpProxy: PROXY, proxyMode: "direct" }),
    ).toBeUndefined();
  });

  it("无视 NO_PROXY 与否都直连", () => {
    expect(
      resolveProxyUrlForRequest(TARGET, {
        httpProxy: PROXY,
        noProxy: "other.test",
        proxyMode: "direct",
      }),
    ).toBeUndefined();
  });

  it("用户环境代理也不生效", () => {
    expect(
      resolveProxyUrlForRequest(TARGET, {
        env: { HTTPS_PROXY: "http://env-proxy:8080" },
        proxyMode: "direct",
      }),
    ).toBeUndefined();
  });
});

describe("proxyMode 不适用于非 HTTP 协议", () => {
  it("file: 等协议不参与代理判定", () => {
    for (const mode of ["inherit", "proxy", "direct"] as const) {
      expect(
        resolveProxyUrlForRequest("file:///tmp/x", { httpProxy: PROXY, proxyMode: mode }),
      ).toBeUndefined();
    }
  });
});
