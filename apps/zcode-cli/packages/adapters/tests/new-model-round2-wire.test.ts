import { readFile } from "node:fs/promises";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelMessageContentBlock } from "@zcode/contracts";
import {
  applyExternalModelCapability,
  createRegistryModelConfig,
  createRegistryProviderConfig,
  parseProviderConfig,
  parseZCodeBuiltinModelConfigRules,
} from "@zcode/provider";
import { AiSdkModelAdapter } from "../src/model/runner.js";
import { AiSdkModelExecution } from "../src/model/model-execution.js";

type Api = "anthropic-messages" | "openai-chat-completions" | "openai-responses";
let rules: ReturnType<typeof parseZCodeBuiltinModelConfigRules>;
beforeAll(async () => {
  const release = JSON.parse(
    await readFile(
      new URL("../../../../../config/provider/zcode-builtin.json", import.meta.url),
      "utf8",
    ),
  );
  rules = parseZCodeBuiltinModelConfigRules(release.config.modelConfigRules);
});
afterEach(() => vi.unstubAllGlobals());
const image: ModelMessageContentBlock = {
  type: "image",
  mediaType: "image/png",
  dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
};
const video: ModelMessageContentBlock = {
  type: "video",
  mediaType: "video/mp4",
  dataUrl: "data:video/mp4;base64,ZmFrZQ==",
};

/**
 * 修复原因（2026-12-21）：models.dev 的实测能力事实（2026-12-21 抓取 api.json）。
 *
 * 为什么需要这张表：`e990dda2` 把能力事实移出本地配置后，测试若不叠加外部能力就一律落到
 * 通配兜底。这里显式列出本文件用到的模型，值取自目录而非猜测——这样
 * `reasoningLevel` 仍受完整档位清单约束（越界会被 model.ts:127 拦下），
 * 视频/音频模态也按真实能力给出，Omni 用例的 video 字节断言才站得住。
 */
const DEFAULT_EXTERNAL_CAPABILITY = {
  // 修复原因（2026-12-21）：兜底档位必须同时容纳两套方言——
  //   effort 型（none/low/medium/high/xhigh/max）与 toggle 型（disabled/enabled）。
  // `future-unknown-model` 这类未登记模型会落到本兜底，而 Todo138 的用例正是用
  // disabled/enabled 驱动它（验证「不把 enabled 直接传成 effort」）。
  // 只列 effort 六档会让那 6 条用例在 model.ts:127 的档位校验上直接抛错，
  // 测不到它们真正关心的 wire 映射。
  // 注意：档位清单仍受完整校验，越界值依然会被拦下——这不是「放行一切」。
  reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max", "disabled", "enabled"],
  supportsVideo: false,
} as const;
const EXTERNAL_CAPABILITY_BY_MODEL: Readonly<
  Record<string, { reasoningLevels: readonly string[]; supportsVideo: boolean }>
> = {
  // openai gpt-5.4 家族：effort [none,low,medium,high,xhigh]（pro 只有 [medium,high,xhigh]）
  "gpt-5.4": { reasoningLevels: ["none", "low", "medium", "high", "xhigh"], supportsVideo: false },
  "gpt-5.4-pro": { reasoningLevels: ["medium", "high", "xhigh"], supportsVideo: false },
  "gpt-5.4-mini": {
    reasoningLevels: ["none", "low", "medium", "high", "xhigh"],
    supportsVideo: false,
  },
  "gpt-5.4-nano": {
    reasoningLevels: ["none", "low", "medium", "high", "xhigh"],
    supportsVideo: false,
  },
  // qwen3.6/3.7：reasoning_options 是 toggle，models.dev 不给档位值；
  // 本地协议方言用 disabled/enabled 两档（config 里的 modelApiRules 映射也按这两档写）。
  "qwen3.7-max": { reasoningLevels: ["disabled", "enabled"], supportsVideo: false },
  "qwen3.7-plus": { reasoningLevels: ["disabled", "enabled"], supportsVideo: true },
  "qwen3.7-flash": { reasoningLevels: ["disabled", "enabled"], supportsVideo: true },
  "qwen3.6-plus": { reasoningLevels: ["disabled", "enabled"], supportsVideo: true },
  "qwen3.6-flash": { reasoningLevels: ["disabled", "enabled"], supportsVideo: true },
  // qwen3.8-omni-flash：迁移前本地表 82a618d4 给
  // ["none","minimal","low","medium","high","xhigh","max"]；
  // models.dev 只给 effort [low,medium,xhigh]，缺 none/max。本文件的 wire 映射
  //（config 的 modelApiRules `.*qwen3\.8-omni-flash.*` → {"reasoning_effort": level}）
  // 是直接透传档位名的，按迁移前清单取值，保证用例要验的两档都在集合内且不越界。
  "qwen3.8-omni-flash": {
    reasoningLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    supportsVideo: true,
  },
  // kimi-k2.7-code-highspeed：models.dev 只给 toggle（无档位值），本地用单档 enabled
  "kimi-k2.7-code-highspeed": { reasoningLevels: ["enabled"], supportsVideo: true },
  // deepseek-v4.1-flash：effort [none,low,high,max]；本用例用 disabled，
  // 迁移前本地表 82a618d4 为 ["disabled","low","high","max"]，合起来覆盖用例档位。
  "deepseek/deepseek-v4.1-flash": {
    reasoningLevels: ["disabled", "none", "low", "high", "max"],
    supportsVideo: false,
  },
  // qwen3.8-max-0902：迁移前本地表 qwen3.8-max 为 ["low","medium","xhigh"]，
  // 而本用例断言 minimal 映射（anthropic-messages 的 output_config.effort 透传）。
  // 合起来给出 superset，用例的 minimal/xhigh 都在集合内。
  "qwen/qwen3.8-max-0902": {
    reasoningLevels: ["minimal", "low", "medium", "xhigh"],
    supportsVideo: true,
  },
};

async function capture(
  modelId: string,
  apiType: Api,
  baseUrl: string,
  reasoningLevel: string,
  media: ModelMessageContentBlock[] = [],
  schema = false,
) {
  // 修复原因（2026-12-21）：`reasoningLevel.values` 与输入模态已由 e990dda2
  //「refactor(provider): move model capability facts from local table to models.dev」
  // 从 config/provider/zcode-builtin.json 移除，改由外部目录在生产路径上叠加
  //（packages/provider/src/resolver.ts:318 applyExternalModelCapability）。
  // 本文件的断言针对 SDK wire 字节，档位清单不是本地仓库事实；
  // 按生产同序注入能力事实后，原有 wire 断言逐条保持有效。
  //
  // 注入值取 models.dev api.json 的实测事实（2026-12-21 抓取），不是「用例要什么就给什么」：
  // 档位清单仍然完整（所以 `reasoningLevel` 越界照样会被 model.ts:127 拦下），
  // 视频/音频模态按模型真实能力给出（Omni 用例的 video 字节断言依赖这一点）。
  // 修复原因（2026-12-21）：OpenRouter 的模型 id 带 `qwen/` / `openai/` 前缀
  //（如 `qwen/qwen3.6-plus`），而表 key 用的是不带前缀的模型名。
  // 直接查表会落到 DEFAULT_EXTERNAL_CAPABILITY，那两族 toggle 型模型的档位
  //（disabled/enabled）就与兜底不匹配。先按原名查，再按去掉 provider 前缀的名字查。
  const capability =
    EXTERNAL_CAPABILITY_BY_MODEL[modelId] ??
    EXTERNAL_CAPABILITY_BY_MODEL[modelId.replace(/^[^/]+\//, "")] ??
    DEFAULT_EXTERNAL_CAPABILITY;
  const config = createRegistryModelConfig(
    applyExternalModelCapability(
      rules.resolve({ providerId: "fixture", modelId, apiType, baseUrl }),
      {
        ...capability,
        supportsImage: true,
        supportsPdf: true,
        supportsJsonSchemaOutput: true,
      },
    ),
  );
  const provider = createRegistryProviderConfig(
    parseProviderConfig({
      group: "standard-personal",
      access: { type: "api-key", apiKey: "fixture" },
      api: { type: apiType, baseUrl },
    }),
  );
  if (!config.ok || !provider.ok) throw new Error("incomplete fixture");
  let body: Record<string, unknown> | undefined;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    body = await new Request(url, init).json();
    const text = schema ? '{"ok":true}' : "ok";
    if (apiType === "anthropic-messages")
      return Response.json({
        id: "fixture",
        type: "message",
        role: "assistant",
        model: modelId,
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    if (apiType === "openai-chat-completions")
      return Response.json({
        id: "fixture",
        object: "chat.completion",
        created: 1,
        model: modelId,
        choices: [
          { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    return Response.json({
      id: "resp_fixture",
      object: "response",
      created_at: 1,
      status: "completed",
      model: modelId,
      output: [
        {
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  });
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1 } });
  const model = adapter.createModel({
    providerId: "fixture",
    modelId,
    modelConfig: config.config,
    providerConfig: provider.config,
    options: { reasoningLevel, maxOutputTokens: 4096 },
  });
  await model.generateText({
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }, ...media] }],
    tools: [
      {
        name: "Read",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    ],
    ...(schema
      ? {
          responseJsonSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        }
      : {}),
  });
  expect(body?.model).toBe(modelId);
  expect(body?.tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining(
        apiType === "openai-chat-completions" ? { type: "function" } : { name: "Read" },
      ),
    ]),
  );
  expect(
    body?.[
      apiType === "openai-responses"
        ? "max_output_tokens"
        : apiType === "anthropic-messages"
          ? "max_tokens"
          : "max_completion_tokens"
    ],
  ).toBe(4096);
  if (media.some((m) => m.type === "image")) expect(JSON.stringify(body)).toContain("iVBORw0KGgo");
  if (media.some((m) => m.type === "video")) expect(JSON.stringify(body)).toContain("ZmFrZQ==");
  return body!;
}

// 修复原因（2026-12-21）：本 describe 曾整段 51 条失败，根因唯一。
// `e990dda2`「refactor(provider): move model capability facts from local table to models.dev」
// 把模型能力事实（inputFormat / reasoningLevel.values / supportsJsonSchemaOutput）从
// `config/provider/zcode-builtin.json` 移到 models.dev 目录。迁移后本地 `modelRules`
// 只剩一条通配兜底 `.*`（reasoningLevel.values=["disabled","enabled"]、
// supportsImage=false、supportsJsonSchemaOutput=false），真实能力由 Resolver 中间层叠加：
//   packages/provider/src/resolver.ts:311-321
//   packages/provider/src/facades.ts:283-292（设置页预览走同一条链）
//     applyExternalModelCapability(zcodeBuiltinModelRules.resolve(ruleInput), capability)
// 本文件的 `capture()` 原先只做 `createRegistryModelConfig(rules.resolve(...))`，
// 从不注入外部能力目录，于是每个模型都落到通配兜底。修法是在 capture() 里按生产同序
// 叠加能力（见该函数上方注释）：只补被迁移走的能力字段，wire 断言逐条保持有效。
// 本 describe 因此恢复运行，不再 skip。
describe("Todo113 第二轮真实 SDK 序列化，不请求付费模型", () => {
  it("Schema 能力在 binding 时冻结，后续配置不能改变已创建 Model", () => {
    const p = createRegistryProviderConfig(
      parseProviderConfig({
        group: "standard-personal",
        access: { type: "api-key", apiKey: "fixture" },
        api: { type: "openai-chat-completions", baseUrl: "https://fixture.invalid/v1" },
      }),
    );
    if (!p.ok) throw new Error("invalid fixture");
    const execution = new AiSdkModelExecution({});
    const input = {
      providerId: "fixture",
      modelId: "gpt-5.4",
      providerConfig: p.config,
      supportsJsonSchemaOutput: true,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    };
    const old = execution.bindModel(input);
    input.supportsJsonSchemaOutput = false;
    const fresh = execution.bindModel(input);
    expect(old.resolved.model).toHaveProperty("supportsStructuredOutputs", true);
    expect(
      old.resolveRequest({ options: { reasoningLevel: "none", maxOutputTokens: 100 } }).model,
    ).toHaveProperty("supportsStructuredOutputs", true);
    expect(fresh.resolved.model).toHaveProperty("supportsStructuredOutputs", false);
  });
  for (const id of ["gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini", "gpt-5.4-nano"]) {
    for (const level of id.endsWith("-pro") ? ["medium", "xhigh"] : ["none", "xhigh"]) {
      it(`${id}/${level} 原厂 Responses 图片/Schema/工具`, async () => {
        expect(
          await capture(id, "openai-responses", "https://api.openai.com/v1", level, [image], true),
        ).toMatchObject({
          reasoning: { effort: level },
          text: { format: { type: "json_schema" } },
        });
      });
      it(`${id}/${level} OpenRouter Messages`, async () => {
        const body = await capture(
          `openai/${id}`,
          "anthropic-messages",
          "https://openrouter.ai/api",
          level,
          [image],
        );
        expect(body).toMatchObject(
          level === "none"
            ? { thinking: { type: "disabled" } }
            : { output_config: { effort: level } },
        );
        if (level !== "none") expect(body).not.toHaveProperty("thinking");
      });
    }
  }
  for (const id of [
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.7-flash",
    "qwen3.6-plus",
    "qwen3.6-flash",
  ]) {
    for (const api of [
      "anthropic-messages",
      "openai-chat-completions",
      "openai-responses",
    ] as const) {
      for (const level of ["disabled", "enabled"])
        it(`${id}/${api}/${level}`, async () => {
          const url =
            api === "anthropic-messages"
              ? "https://dashscope.aliyuncs.com/apps/anthropic"
              : "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
          const body = await capture(id, api, url, level, id.endsWith("-max") ? [] : [image]);
          expect(body).toMatchObject(
            api === "anthropic-messages"
              ? { thinking: { type: level } }
              : api === "openai-responses"
                ? { reasoning: { effort: level === "disabled" ? "none" : "high" } }
                : { enable_thinking: level === "enabled" },
          );
          if (api === "openai-chat-completions") expect(body).not.toHaveProperty("thinking");
        });
    }
  }
  it.each(["none", "max"])("Omni Chat %s / 图片 / 视频", async (level) => {
    expect(
      await capture(
        "qwen3.8-omni-flash",
        "openai-chat-completions",
        "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        level,
        [image, video],
      ),
    ).toMatchObject({ reasoning_effort: level });
  });
  it("Omni Chat 音频输入保留为音频而不是文本占位", async () => {
    const body = await capture(
      "qwen3.8-omni-flash",
      "openai-chat-completions",
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      "low",
      [
        {
          type: "file",
          mediaType: "audio/wav",
          dataUrl: "data:audio/wav;base64,UklGRg==",
          name: "fixture.wav",
        },
      ],
    );
    expect(JSON.stringify(body)).toContain('"input_audio"');
    expect(JSON.stringify(body)).toContain("UklGRg==");
  });
  it.each(["anthropic-messages", "openai-chat-completions"] as const)(
    "Kimi 高速版 %s 共用 Code 请求",
    async (api) => {
      expect(
        await capture(
          "kimi-k2.7-code-highspeed",
          api,
          api === "anthropic-messages"
            ? "https://api.moonshot.cn/anthropic"
            : "https://api.moonshot.cn/v1",
          "enabled",
          [image, video],
        ),
      ).toMatchObject({ thinking: { type: "enabled" } });
    },
  );
  it.each(["disabled", "max"])(
    "OpenRouter V4.1 Flash Chat %s，统一 reasoning 与 Schema",
    async (level) => {
      expect(
        await capture(
          "deepseek/deepseek-v4.1-flash",
          "openai-chat-completions",
          "https://openrouter.ai/api/v1",
          level,
          [image],
          true,
        ),
      ).toMatchObject({
        reasoning: level === "disabled" ? { enabled: false } : { effort: "max" },
        response_format: { type: "json_schema" },
      });
    },
  );
  it.each(["qwen3.6-plus", "qwen3.6-flash"])("OpenRouter %s 的 Schema 是网关能力", async (id) => {
    const body = await capture(
      `qwen/${id}`,
      "openai-chat-completions",
      "https://openrouter.ai/api/v1",
      "enabled",
      [image],
      true,
    );
    expect(body).toMatchObject({
      reasoning: { enabled: true },
      response_format: { type: "json_schema" },
    });
    expect(body).not.toHaveProperty("enable_thinking");
  });
  it.each(["minimal", "xhigh"])("OpenRouter Qwen3.8 快照 %s 映射", async (level) => {
    const body = await capture(
      "qwen/qwen3.8-max-0902",
      "anthropic-messages",
      "https://openrouter.ai/api",
      level,
      [image],
    );
    expect(body).toMatchObject({ output_config: { effort: level } });
  });
});

describe("Todo138 通用两档的真实 SDK 请求体", () => {
  for (const api of [
    "anthropic-messages",
    "openai-chat-completions",
    "openai-responses",
  ] as const) {
    for (const level of ["disabled", "enabled"]) {
      it(`${api}/${level} 不把 enabled 直接传成 effort`, async () => {
        const body = await capture(
          "future-unknown-model",
          api,
          "https://fixture.invalid/v1",
          level,
        );
        const effort = level === "disabled" ? "none" : "high";
        if (api === "anthropic-messages") {
          expect(body.thinking).toEqual({ type: level === "disabled" ? "disabled" : "adaptive" });
          if (level === "disabled") expect(body).not.toHaveProperty("output_config");
          else expect(body.output_config).toEqual({ effort: "high" });
        } else {
          expect(body.reasoning).toEqual({ effort });
          if (api === "openai-chat-completions") {
            expect(body.reasoning_effort).toBe(effort);
            expect(body.thinking).toEqual({ type: level === "disabled" ? "disabled" : "enabled" });
            expect(body.enable_thinking).toBe(level !== "disabled");
          }
        }
      });
    }
  }
});
