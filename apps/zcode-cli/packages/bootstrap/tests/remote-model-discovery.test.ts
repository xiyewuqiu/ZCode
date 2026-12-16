import { describe, expect, it } from "vitest";
import {
  RemoteModelDiscoveryError,
  resolveRemoteModelsEndpoint,
} from "../src/app/remote-model-discovery.js";

/**
 * 发现端点推导的契约。
 *
 * 各家的 models 端点都挂在 API 根下（`{root}/models`），但用户填的 baseUrl 可能已经带了
 * `/v1`、`/v1/chat/completions` 甚至尾斜杠。推错会直接 404，所以这里逐种写法钉死。
 */
describe("resolveRemoteModelsEndpoint", () => {
  it("裸域名补 /v1/models", () => {
    expect(resolveRemoteModelsEndpoint("https://api.example.com")).toBe(
      "https://api.example.com/v1/models",
    );
  });

  it("已带尾斜杠不产生双斜杠", () => {
    expect(resolveRemoteModelsEndpoint("https://api.example.com/")).toBe(
      "https://api.example.com/v1/models",
    );
  });

  it("已带 /v1 时不重复追加", () => {
    expect(resolveRemoteModelsEndpoint("https://api.example.com/v1")).toBe(
      "https://api.example.com/v1/models",
    );
  });

  it("带 /v1/chat/completions 时回到 API 根", () => {
    expect(resolveRemoteModelsEndpoint("https://api.example.com/v1/chat/completions")).toBe(
      "https://api.example.com/v1/models",
    );
  });

  it("带 /v1/responses 时回到 API 根", () => {
    expect(resolveRemoteModelsEndpoint("https://api.example.com/v1/responses")).toBe(
      "https://api.example.com/v1/models",
    );
  });

  it("保留网关前缀路径", () => {
    expect(resolveRemoteModelsEndpoint("https://gw.example.com/openai/v1")).toBe(
      "https://gw.example.com/openai/v1/models",
    );
  });

  it("丢弃 query 与 hash", () => {
    expect(resolveRemoteModelsEndpoint("https://api.example.com/v1?x=1#frag")).toBe(
      "https://api.example.com/v1/models",
    );
  });

  it("Anthropic Messages 协议明确拒绝而不是发必然 404 的请求", () => {
    expect(() => resolveRemoteModelsEndpoint("https://api.anthropic.com/v1/messages")).toThrow(
      RemoteModelDiscoveryError,
    );
  });

  it("空 baseUrl 报供应商不可用", () => {
    try {
      resolveRemoteModelsEndpoint("   ");
      throw new Error("应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteModelDiscoveryError);
      expect((error as RemoteModelDiscoveryError).code).toBe("provider-unavailable");
    }
  });

  it("非法 URL 报供应商不可用", () => {
    try {
      resolveRemoteModelsEndpoint("not-a-url");
      throw new Error("应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteModelDiscoveryError);
      expect((error as RemoteModelDiscoveryError).code).toBe("provider-unavailable");
    }
  });
});
