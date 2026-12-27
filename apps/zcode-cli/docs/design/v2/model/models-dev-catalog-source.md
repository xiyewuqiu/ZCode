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

## CLI 候选、能力和继承（2026-12-26）

```text
配置 + 目录 + 个人规则 → 当前执行环境的 Registry（已应用版本）
  ├─ 可见成员 → 主模型列表 / 精确查询（含增强器专用模型）/ 工作流 ModelCatalogPort
  │              └─ 各会话独立读取当前选择；列举、探测、增强和派生不写回父会话
  └─ 完整身份与档位校验 → ModelFactory → 本次 Active Model（含内部授权执行）
```

- 候选以 `(providerId, modelId)` 精确区分，保留 Registry 顺序、同名异源和带 `/` 的型号。公开候选和公开点查不包含 hidden Provider；内部授权执行仍可通过原 Registry 精确查找。不得用发现列表、连接配置、展示名或单独 `modelId` 补出可执行候选。
- 枚举每次只读一份当前视图。主模型、增强器点查和工作流窄目录共用同一投影；容量、输入输出格式、输出上限和推理档位来自该条目的生效配置，按接口裁剪。主动选型默认最高公开档；连通性探测独立取最低档；缺失、过期或不支持的历史档位不自动补成最高档。
- 会话当前项按两段身份匹配，不用进程默认值。CLI 的下一条输入默认选择与已准入选择仍然分离。子代理先用执行覆盖，再用显式 profile；既有内置默认规则未命中或不可用才继承父执行模型。显式选择无效不得回落。增强器专用选择仅作用于本次请求，未指定时由调用端传入其选择，不借用执行 App 的其他会话选型。
- 工作流按 persona → run 显式选择 → resume pin → 父会话选择。显式覆盖独立复制身份及档位；pin 与父选择同身份时也在判定点复制父选择，不能等异步 child 装配结束再读一次已切换的父模型。只有无 pin、无显式覆盖时才直接跟随父会话。分叉点缺少档位只允许同 Provider **且**同型号的父会话补齐；没有分叉点选型或遇到单轮加速卡时继续继承父常驻选择。
- 供应商发现、连通性测试在刷新后只借用同工作区键、身份（空时取路径）、执行目录和连接代的 App；否则创建并释放临时 App。取消或借用实例失效后不回传迟到结果。远端发现仅展示；已配置成员以该供应商生效的容量及图片能力为准，未配置成员保留发现提示，未知不写成 `false`。

回归场景（源码不代表运行通过）：两会话共享同一 Registry，选择同名不同供应商、不同档位及能力；切换一方、替换目录或移除成员后另一方不漂移。隐藏项不可选但可内部执行。派生及工作流覆盖不共享可变选项。相同路径重连、不同 worktree、探测中撤销及临时 App 释放分别验证。

## 会话选型与目录失效边界（2026-12-27）

```text
会话意图 → Registry 当前公开成员 → 独立的选型副本与能力投影 → 建模前按当前条目重验
历史 / 分叉 → 不完整或已失效 → 不绑定，不改原意图或全局默认 → 仍可按身份查询现有容量
工作区探测 → 刷新 → 同目标 ready 实例持有驻留引用 / 临时 App → 复核归属 → 归还或关闭
```

- 只有无父会话的全新交互或工作流根会话可以使用环境推荐。分叉和辅助对话的历史选型不完整、已下架或档位过期时仍可打开，不能替换成父模型、同名模型或推荐档。普通显式切换与执行仍须严格校验；旧字符串入口仅接受身份，不将已下架成员当成未知供应商。
- 隐藏供应商、加速卡、闲时专用供应商和停用成员不参与公开选择、默认推荐及探测。临时执行选型也不得通过辅助对话的直接复制、父回退或工作流绑定进入常驻选择。persona 和 run 仅校验优先级胜出的整条选择；旧 pin 只含身份，不为不同身份推断档位。
- 目录只决定后续执行和读取。相同身份更新档位、窗口或模态时，旧候选和已构造模型不变，新读取只用新能力，旧档位不得送入 Adapter。窗口和输出上限只投影正安全整数；点查明确返回其他身份、停用或未命中时不查备用目录。只有没有点查接口的宿主才读一次列表。
- 跨窗口复用服务只共享目录，不共享会话选择。旧宿主的列表若只剩停用条目，不能据此判定供应商可切换；执行专用身份即使出现在旧列表或点查中也不提供常驻会话窗口。另一窗口的同名可用模型及档位不受影响。
- 探测不借用启动、退休或交接中的会话。并发请求分别持有原实例的驻留引用，结束时各归还一次；取消、换绑和退休后，迟到的发现响应不得再读取原 App 的目录。只有本次创建的临时 App 由本次关闭，失败路径同样释放。

回归：同名异源切换和同身份目录替换、旧分叉缺档、执行专用选择直接复制、显式工作流覆盖、点查错配、并发探测与交接、临时探测失败。以上是验收条件，不是运行结果。

## 守卫

- `scripts/test/builtin-capability-strip.test.mjs`：能力字段回流本地配置即失败。
- `scripts/verify-builtin-capability-strip.mjs`：逐模型校验在售模型都能从目录取到能力。
- `scripts/strip-builtin-model-capabilities.mjs`：剥离脚本（幂等，可重复执行）。

## 相关契约

- `docs/working-memory/provider-refactor/design/registry/configuration.md`
- `docs/working-memory/provider-refactor/design/registry/model-creation.md`
