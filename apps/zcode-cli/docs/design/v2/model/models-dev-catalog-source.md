# Models.dev Catalog Source

## Status

Active again, 2026-12-18. Previously retired 2026-08-24; see "Why it came back" below.

## 决策

模型**能力事实**（context window、maxOutputTokens、图片/视频/PDF 支持、推理档位）
由 `models.dev` 提供，不再由 `config/provider/zcode-builtin.json` 本地维护。

`Built-in` 配置只保留三类本地才有答案的东西：

| 保留内容 | 位置 | 为什么必须本地 |
| --- | --- | --- |
| 连接语义 | `providerConfigRules.*.config.api` / `.access` / `.logo` | 决定用哪个 SDK、请求打到哪、怎么鉴权 |
| 在售名单与下架标记 | `builtinModelIds`、`templateModelRules[].config.enabled` | 产品策展：哪些模型允许选、哪些故意下架 |
| 协议方言 | `optionSpecs.*.map` | 把档位翻译进请求体，外部目录给不出 |

能力字段（`properties.contextWindow` / `inputFormat` / `outputFormat` /
`supportsToolCall` / `supportsJsonSchemaOutput`、`optionSpecs.reasoningLevel.values` /
`maxOutputTokens.max`）已全部从 JSON 中移除，唯一例外是那条全局兜底规则
`modelRules[modelMatch=".*"]`：目录只覆盖在售模型，离线/目录改版/新模型刚发布时
必须靠它让模型仍然可执行。

## Why it came back

2026-08-24 的退役理由是「会形成第二个模型事实源」。这个判断在当时的架构下成立，
但代价是本地表必须持续手抄上游能力，而手抄必然会漏：

- `deepseek-4.1-flash` 因为规则写成 `deepseek-v4[.-]1-flash`（少了可选 `v` 前缀），
  被判成不支持图片。用户在 UI 里看不到任何异常，直到发图请求被本地校验拒绝。

这不是孤例，是「手工维护上游事实」这条路线本身的结构性问题。重新引入时我们用
**单一权威源**而非双源的方式解决：本地不再声明任何能力，`models.dev` 不是兜底
而是唯一来源，本地规则退化为「查不到时让模型可用」的最小基线。

## 实现边界

- 能力定义、id 归一化、叠加逻辑：`packages/provider/src/external-model-capability.ts`
- 抓取与缓存（7MB、TTL 24h、失败保留旧值、并发共享单次请求）：
  `packages/provider-node/src/external-model-catalog.ts`
- 叠加优先级：内置规则 → 外部目录 → 用户个人规则。
  用户显式配置永远最高，目录不可用时退回内置，绝不清空能力。
- Registry 与设置页预览**共用同一份目录**（`ProviderSettingsFacade.resolveModelConfig`），
  避免「预览说支持图片、实际请求被拒」。
- 目录刷新不阻塞启动：Registry 先按本地基线解析，目录到达后补一次刷新。

## 守卫

- `scripts/test/builtin-capability-strip.test.mjs`：能力字段回流本地配置即失败。
- `scripts/verify-builtin-capability-strip.mjs`：逐模型校验在售模型都能从目录取到能力。
- `scripts/strip-builtin-model-capabilities.mjs`：剥离脚本（幂等，可重复执行）。

## 相关契约

- `docs/working-memory/provider-refactor/design/registry/configuration.md`
- `docs/working-memory/provider-refactor/design/registry/model-creation.md`
