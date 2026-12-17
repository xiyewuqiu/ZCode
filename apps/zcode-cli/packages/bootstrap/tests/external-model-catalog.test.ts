import { describe, expect, it } from "vitest";
import {
  ExternalModelCatalogLoader,
  normalizeModelIdForCatalog,
  parseExternalModelCatalog,
} from "@zcode/provider-node";

/**
 * models.dev 目录接入的契约。
 *
 * 这套东西的意义：ZCode 原本在本地维护 295KB 的模型能力表，漏一条规则就静默
 * 降级（deepseek-4.1-flash 因为少了 v 前缀被判成不支持图片）。改由外部权威源
 * 提供能力事实，但必须保证三件事：
 * 1. 归一化匹配能覆盖各家不同写法；
 * 2. 目录不可用时返回 null，让调用方保留本地兜底，而不是把能力清空；
 * 3. 7MB 目录不会被反复抓取，也不会因为刷新失败把已有能力丢掉。
 */

const fakeCatalog = {
  "zai-org": {
    models: {
      "GLM-5.3-Flash": {
        attachment: true,
        reasoning: true,
        reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }],
        tool_call: true,
        structured_output: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1_000_000, output: 128_000 },
      },
      "GLM-5.3": {
        attachment: false,
        reasoning: true,
        modalities: { input: ["text"], output: ["text"] },
        limit: { context: 500_000, output: 128_000 },
      },
    },
  },
  deepseek: {
    models: {
      "deepseek-v4.1-flash": {
        attachment: true,
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        limit: { context: 1_048_576, output: 393_216 },
      },
    },
  },
};

const okFetch = async () =>
  new Response(JSON.stringify(fakeCatalog), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("normalizeModelIdForCatalog", () => {
  it("去 provider 前缀", () => {
    expect(normalizeModelIdForCatalog("zai-org/GLM-4.6")).toBe(
      normalizeModelIdForCatalog("GLM-4.6"),
    );
  });

  it("忽略大小写与 . - _ 分隔符", () => {
    const target = normalizeModelIdForCatalog("deepseek-v4.1-flash");
    for (const variant of [
      "DeepSeek-V4-1-Flash",
      "deepseek_v4_1_flash",
      "deepseek4.1flash",
      "openrouter/deepseek-v4.1-flash",
    ]) {
      expect(normalizeModelIdForCatalog(variant), variant).toBe(target);
    }
  });

  it("带 v 与不带 v 是同一个键（最初那个 bug 的正解）", () => {
    expect(normalizeModelIdForCatalog("deepseek-v4.1-flash")).toBe(
      normalizeModelIdForCatalog("deepseek-4.1-flash"),
    );
  });

  it("不误伤以 v 开头但后面不是数字的名字", () => {
    expect(normalizeModelIdForCatalog("vicuna-13b")).toBe("vicuna13b");
    expect(normalizeModelIdForCatalog("vllm")).toBe("vllm");
  });

  it("不同模型不会被折叠成同一个键", () => {
    expect(normalizeModelIdForCatalog("glm-4.6")).not.toBe(
      normalizeModelIdForCatalog("glm-4.5"),
    );
  });
});

describe("parseExternalModelCatalog", () => {
  it("提取图片/上下文/推理档位/工具能力", () => {
    const catalog = parseExternalModelCatalog(fakeCatalog);
    expect(catalog).not.toBeNull();

    const glm = catalog!.lookup("GLM-5.3-Flash");
    expect(glm?.supportsImage).toBe(true);
    expect(glm?.contextWindow).toBe(1_000_000);
    expect(glm?.maxOutputTokens).toBe(128_000);
    expect(glm?.reasoningLevels).toEqual(["low", "high"]);
    expect(glm?.supportsToolCall).toBe(true);
    expect(glm?.supportsJsonSchemaOutput).toBe(true);
  });

  it("模型名不带 v 前缀也能查到（这正是最初那个 bug）", () => {
    const cap = parseExternalModelCatalog(fakeCatalog)!.lookup("deepseek-4.1-flash");
    expect(cap?.supportsImage).toBe(true);
    expect(cap?.supportsPdf).toBe(true);
  });

  it("不支持图片的模型如实返回 false", () => {
    expect(parseExternalModelCatalog(fakeCatalog)!.lookup("GLM-5.3")?.supportsImage).toBe(false);
  });

  it("目录里没有的模型返回 null，而不是猜一个能力", () => {
    expect(parseExternalModelCatalog(fakeCatalog)!.lookup("some-unknown-model")).toBeNull();
  });

  it("纯 toggle 型推理不编造档位", () => {
    const catalog = parseExternalModelCatalog({
      p: { models: { m: { reasoning: true, reasoning_options: [{ type: "toggle" }] } } },
    });
    // 支持推理但没有档位：返回空数组，表示「不能选档位」
    expect(catalog!.lookup("m")?.reasoningLevels).toEqual([]);
  });

  it("空目录返回 null，而不是一个查不到任何东西的空壳", () => {
    expect(parseExternalModelCatalog({})).toBeNull();
    expect(parseExternalModelCatalog(null)).toBeNull();
    expect(parseExternalModelCatalog("nope")).toBeNull();
  });
});

describe("ExternalModelCatalogLoader", () => {
  it("HTTP 失败返回 null，不抛错", async () => {
    const loader = new ExternalModelCatalogLoader({
      fetch: async () => new Response("nope", { status: 503 }),
    });
    expect(await loader.get()).toBeNull();
    expect(loader.peek()).toBeNull();
  });

  it("网络异常返回 null，不抛错", async () => {
    const loader = new ExternalModelCatalogLoader({
      fetch: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(await loader.get()).toBeNull();
  });

  it("缓存有效期内不重复抓取", async () => {
    let calls = 0;
    const loader = new ExternalModelCatalogLoader({
      ttlMs: 60_000,
      now: () => 1_000,
      fetch: async () => {
        calls += 1;
        return okFetch();
      },
    });
    await loader.get();
    await loader.get();
    await loader.get();
    expect(calls).toBe(1);
  });

  it("并发调用共享同一次请求，不放大成 N 次 7MB 下载", async () => {
    let calls = 0;
    const loader = new ExternalModelCatalogLoader({
      ttlMs: 60_000,
      now: () => 1_000,
      fetch: async () => {
        calls += 1;
        return okFetch();
      },
    });
    await Promise.all([loader.get(), loader.get(), loader.get(), loader.get()]);
    expect(calls).toBe(1);
  });

  it("缓存过期后会刷新", async () => {
    let calls = 0;
    let clock = 0;
    const loader = new ExternalModelCatalogLoader({
      ttlMs: 1_000,
      now: () => clock,
      fetch: async () => {
        calls += 1;
        return okFetch();
      },
    });
    await loader.get();
    clock = 5_000;
    await loader.get();
    expect(calls).toBe(2);
  });

  it("刷新失败时保留上一次成功的能力，不清空", async () => {
    let clock = 0;
    let fail = false;
    const loader = new ExternalModelCatalogLoader({
      ttlMs: 1_000,
      now: () => clock,
      fetch: async () => {
        if (fail) throw new Error("offline");
        return okFetch();
      },
    });
    await loader.get();
    expect(loader.peek()?.lookup("GLM-5.3-Flash")?.supportsImage).toBe(true);

    fail = true;
    clock = 5_000;
    const afterFailure = await loader.get();
    // 拿不到新目录，但仍返回旧值——绝不能让模型能力在离线时凭空消失
    expect(afterFailure).not.toBeNull();
    expect(afterFailure?.lookup("GLM-5.3-Flash")?.supportsImage).toBe(true);
  });

  it("peek 不触发网络", async () => {
    let calls = 0;
    const loader = new ExternalModelCatalogLoader({
      fetch: async () => {
        calls += 1;
        return okFetch();
      },
    });
    expect(loader.peek()).toBeNull();
    expect(calls).toBe(0);
  });
});
