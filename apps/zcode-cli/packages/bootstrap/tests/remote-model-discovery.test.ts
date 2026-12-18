import { describe, expect, it } from "vitest";
import {
  RemoteModelDiscoveryError,
  listRemoteModels,
  resolveRemoteModelsEndpoint,
} from "../src/app/remote-model-discovery.js";
import type { ProviderRegistryModelSource } from "../src/app/provider-registry-model-runtime.js";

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

  it("空 baseUrl 报供应商未配置", () => {
    try {
      resolveRemoteModelsEndpoint("   ");
      throw new Error("应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteModelDiscoveryError);
      expect((error as RemoteModelDiscoveryError).code).toBe("provider-not-configured");
    }
  });

  it("非法 URL 报供应商未配置", () => {
    try {
      resolveRemoteModelsEndpoint("not-a-url");
      throw new Error("应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteModelDiscoveryError);
      expect((error as RemoteModelDiscoveryError).code).toBe("provider-not-configured");
    }
  });
});

/**
 * 发现入口的存在性判断契约。
 *
 * 这一组是死锁回归：Registry 只发布**有可执行模型**的供应商，成员为空的供应商
 * 因此不在 Registry 里。若发现入口用 Registry 判断存在性，就会把
 * 「还没配模型」误报成「供应商不存在」，用户既拉不到模型也没法补齐成员。
 */
describe("listRemoteModels 的存在性判断", () => {
  const baseConfig = {
    group: "standard-personal",
    api: { type: "openai-chat-completions", baseUrl: "https://api.example.com/v1" },
    access: { type: "api-key", apiKey: "sk-test" },
  };

  function createRegistry(options: {
    hasRegistryProvider?: boolean;
    connectionConfig?: unknown;
  }): ProviderRegistryModelSource {
    return {
      getView: () => ({ revision: 1, providers: [] }),
      getProvider: () =>
        options.hasRegistryProvider
          ? ({ providerId: "p", providerName: "p", config: options.connectionConfig, models: [] } as never)
          : undefined,
      ...(options.connectionConfig === null
        ? {}
        : { getProviderConfig: () => options.connectionConfig as never }),
      getModel: () => undefined,
      validateSelection: () => ({ ok: true }),
      onDidChange: () => () => {},
    };
  }

  it("成员为空、只有解析层配置时仍然发起发现请求", async () => {
    const requested: string[] = [];
    const fetchImpl = (async (url: string) => {
      requested.push(String(url));
      return new Response(JSON.stringify({ data: [{ id: "m-1" }, { id: "m-2" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    const listing = await listRemoteModels("p", {
      // 关键：hasRegistryProvider = false —— 模拟「成员为空所以不在 Registry」。
      registry: createRegistry({ hasRegistryProvider: false, connectionConfig: baseConfig }),
      fetch: fetchImpl,
    });

    expect(requested).toEqual(["https://api.example.com/v1/models"]);
    expect(listing.models.map((model) => model.modelId)).toEqual(["m-1", "m-2"]);
  });

  it("配置里确实不存在该供应商时报 provider-not-found", async () => {
    await expect(
      listRemoteModels("ghost", {
        registry: createRegistry({ hasRegistryProvider: false, connectionConfig: undefined }),
        fetch: (async () => new Response("{}")) as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: "provider-not-found" });
  });

  it("缺少 Base URL 时报 provider-not-configured，而不是不存在", async () => {
    await expect(
      listRemoteModels("p", {
        registry: createRegistry({
          connectionConfig: { group: "standard-personal", access: { type: "api-key", apiKey: "k" } },
        }),
        fetch: (async () => new Response("{}")) as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: "provider-not-configured" });
  });

  it("没有 API Key 时报 no-credentials", async () => {
    await expect(
      listRemoteModels("p", {
        registry: createRegistry({
          connectionConfig: {
            group: "standard-personal",
            api: { type: "openai-chat-completions", baseUrl: "https://api.example.com/v1" },
            access: { type: "api-key" },
          },
        }),
        fetch: (async () => new Response("{}")) as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: "no-credentials" });
  });

  it("装配未提供 getProviderConfig 时退回 Registry 视图，保持既有行为", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ id: "legacy" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;

    const listing = await listRemoteModels("p", {
      registry: createRegistry({ hasRegistryProvider: true, connectionConfig: baseConfig }),
      fetch: fetchImpl,
    });

    expect(listing.models.map((model) => model.modelId)).toEqual(["legacy"]);
  });
});
