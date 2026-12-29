import { z } from "zod";
import { sparseShape } from "@zcode/shared/config-schema";

export const providerApiTypeDataSchema = z.enum([
  "anthropic-messages",
  "openai-chat-completions",
  "openai-responses",
  // 2026-12-01 新增 Google 原生协议，见 apps/zcode-cli/docs/design/v2/model/google-gemini-protocols.md
  "google-interactions",
  "google-generative-ai",
]);
export const providerGroupDataSchema = z.enum([
  "standard-personal",
  "zai-family",
  "bigmodel-family",
]);
export const zhipuAccountModeDataSchema = z.enum([
  "start-plan",
  "individual-coding-plan",
  "team-coding-plan",
  "off-peak",
  // 加速卡访问类别；与 zcodeProviderAccountAccessSchema.mode 同值，改动需同步两处。
  "highspeed",
]);
export const providerVisibilityDataSchema = z.enum(["visible", "hidden"]);
export const providerLogoDataSchema = z
  .object({ type: z.literal("builtin"), key: z.string().min(1) })
  .strict();

const nonBlankRequiredString = z.string().refine((value) => value.trim().length > 0, {
  message: "必填配置不能为空",
  params: { configIssueCode: "required-field-missing" },
});

export const apiKeyAccessDataSchema = z
  .object({
    type: z.enum(["api-key", "zhipu-coding-plan-api-key"]),
    apiKey: z.string().nullable().optional(),
    apiKeyManagementUrl: z.string().url().nullable().optional(),
  })
  .strict();
export const completeApiKeyAccessDataSchema = apiKeyAccessDataSchema.extend({
  apiKey: nonBlankRequiredString,
});

export const completeZhipuAccountAccessDataSchema = z
  .object({
    type: z.literal("zhipu-account"),
    accountType: z.enum(["zai", "bigmodel"]),
    mode: zhipuAccountModeDataSchema,
    entitled: z.boolean(),
  })
  .strict();
export const zhipuAccountAccessDataSchema = z
  .object({
    ...sparseShape(completeZhipuAccountAccessDataSchema.shape),
    type: completeZhipuAccountAccessDataSchema.shape.type,
  })
  .strict();
export const providerAccessDataSchema = z.discriminatedUnion("type", [
  apiKeyAccessDataSchema,
  zhipuAccountAccessDataSchema,
]);
export const completeProviderAccessDataSchema = z.discriminatedUnion("type", [
  completeApiKeyAccessDataSchema,
  completeZhipuAccountAccessDataSchema,
]);

export const completeProviderApiDataSchema = z
  .object({
    type: providerApiTypeDataSchema,
    baseUrl: nonBlankRequiredString.pipe(z.string().url()),
    headers: z.record(z.string(), z.string()).readonly().nullable().optional(),
  })
  .strict();
export const providerApiDataSchema = z
  .object({
    ...sparseShape(completeProviderApiDataSchema.shape),
    baseUrl: z.string().url().nullable().optional(),
  })
  .strict();
// Personal 允许暂存编辑中的 endpoint；完整 schema 仍拒绝，且只影响该 Provider 的准入。
export const personalProviderApiDataSchema = providerApiDataSchema.extend({
  baseUrl: z.string().nullable().optional(),
});

const modelIdsDataSchema = z.array(z.string().min(1)).readonly().nullable().optional();

/**
 * 供应商网络出口策略。
 *
 * - `inherit`（缺省）：跟随全局 `ConfigKey.HttpProxy` 与 NO_PROXY，行为与该字段出现前一致。
 * - `proxy`：强制走全局代理地址，即使目标命中 NO_PROXY 也照样代理。
 * - `direct`：强制直连，即使全局配了代理也不代理。
 *
 * 只表达「用不用代理」，不承载代理地址本身——地址仍只有一处全局配置，
 * 避免每个供应商各存一份 URL 后，排障时不知道该看哪一份。
 */
export const providerProxyModeDataSchema = z.enum(["inherit", "proxy", "direct"]);

export const providerConfigDataSchema = z
  .object({
    group: providerGroupDataSchema.nullable().optional(),
    logo: providerLogoDataSchema.nullable().optional(),
    access: providerAccessDataSchema.nullable().optional(),
    api: providerApiDataSchema.nullable().optional(),
    builtinModelIds: modelIdsDataSchema,
    /**
     * 该供应商在 models.dev 里对应的 provider id。
     *
     * 只在 baseUrl 无法反推时写（同一 host 挂多个产品、或目录缺 api 字段）。
     * 这是产品身份映射，不是模型清单：上游发新模型不需要改它。
     */
    catalogProviderId: z.string().min(1).nullable().optional(),
    /**
     * 目录尚未收录、但确认在售的模型。
     *
     * 名单以目录派生为主（见 resolver 的 resolveSelectableModelIds），这里只放
     * 目录查不到的例外。这样上游发的新模型不必有人改 JSON 就能出现在列表里。
     * 修复原因（2026-12-29）：旧注释引用的 resolveBuiltinModelIds 已不存在，改指现行入口。
     */
    catalogModelExceptions: modelIdsDataSchema,
    personalModelIds: modelIdsDataSchema,
    /**
     * 用户主动移除的内置模型。
     *
     * 内置成员来自产品策展，用户改不了配置本身；但他们有正当理由不想要其中某几个
     * （套餐用不上、只想留一个便宜的）。之前这些模型是「不能删除」的，
     * 用户只能忍着一个长列表。这里记录用户的排除意图，resolver 在成员并集里减掉。
     *
     * 只影响成员展示与选择，不改内置定义——所以恢复默认、切设备、
     * 重装之后这个排除仍然有效，因为它在个人配置里。
     */
    disabledBuiltinModelIds: modelIdsDataSchema,
    modelOrder: modelIdsDataSchema,
    visibility: providerVisibilityDataSchema.nullable().optional(),
    proxyMode: providerProxyModeDataSchema.nullable().optional(),
  })
  .strict();
export const completeProviderConfigDataSchema = providerConfigDataSchema.extend({
  group: providerGroupDataSchema,
  access: completeProviderAccessDataSchema,
  api: completeProviderApiDataSchema,
});

export const providerTemplateNameMapDataSchema = z
  .object({
    "zh-CN": z.string().min(1).optional(),
    "en-US": z.string().min(1).optional(),
  })
  .strict();
export const providerTemplateDataSchema = z
  .object({
    templateId: z.string().min(1),
    templateNameMap: providerTemplateNameMapDataSchema,
    config: providerConfigDataSchema,
  })
  .strict();
