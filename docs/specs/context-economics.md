# Context Economics

## 状态

当前实现规格（C7）。本文是上下文经济学跨模块不变量的唯一规则入口；`docs/specs/desktop-agent-evolution.md`、compact 设计文档、缓存命中率说明和 context composition 文档只保留范围引用，不复制本文件的规则。

## 1. 目标与非目标

上下文经济学负责回答：一次模型请求的上下文事实来自哪里、何时可以估算、何时可以判定压缩安全、工具结果怎样进入上下文，以及稳定 prompt 前缀怎样保持可比较。

目标：

1. 把 provider measured usage、本地 estimated usage、cache observation、compact boundary、tool result budget 和 prompt prefix stability 放进同一套事实分层。
2. 让 compact、tool result 和 prompt 组装复用现有 canonical owner，不再产生第二份 tracker、token estimator、cache、context index 或 admission 状态。
3. 把上下文窗口准入、输出上限和 provider 超窗恢复明确拆成三个决策，避免把诊断估算当成 provider 事实。
4. 让失败、取消、缺报和损坏历史都保持可恢复且可审计的语义，不把被截断或未闭合的结果伪装成成功事实。

非目标：

- 不改变 `shared/contracts`、`apps/zcode-cli/packages/contracts` 或 provider wire contract。
- 不让 Context Service 拥有 prompt、cache、compact 或模型 admission 状态；它只拥有 workspace index engine、generation、watcher 和 retirement 生命周期。
- 不在 `runtime/compact/**` 之外复制一套 compact、cache 或 token 估算实现；私有拆分只能委托已有 canonical 逻辑。
- 不把 `context composition` 的估算 breakdown 变成 provider admission 权威。

## 2. 所有者与事实分层

```text
provider response usage ──┐
request execution model ──┼─> main turn settlement ──> ModelComplete / usage projection
final provider messages ──┘          │
                                     └─> ModelCacheObservationTracker（唯一比较器）

runtime history ── raw safety scan ── compact policy ── summary commit
       │                                      │                    │
       └──────────── local estimate ◄─────────┘                    └─ replace history → reset cache baseline

ContextService ── workspace index lifecycle / watcher only
```

### 2.1 Measured

Measured 只表示 provider 在**本次执行请求**中明确上报、且字段足以支撑该结论的事实：

- `totalTokens` 是非负安全整数时，可以直接作为 measured total。
- `totalTokens` 缺失时，只有 `inputTokens` 与 `outputTokens` 同时是非负安全整数，才能以二者之和作为 measured total。
- `cacheReadTokens` 和 `cacheWriteTokens` 是 input 的子集，不是 total 的组成替代品。任一侧缺报都保持 unknown；不能把缺报补成零，也不能用 cache 子集拼出上下文总量。
- compact boundary 的 `postCompactTokenCount` 只有在上述 measured total 可得时才写入；本地重新估算的 post-compact 数值只能写 `truePostCompactTokenCount`。

### 2.2 Estimated

以下均是 estimated，不能伪装成 measured，也不能单独证明 provider 会接受请求：

- `estimateMessageTokens` 产生的消息估算。
- `estimateRequestToolsTokens` 产生的工具定义估算。
- `truePostCompactTokenCount`。
- context composition 的 category breakdown、`estimatedTokens` 和预览值。
- 缺少 provider anchor 时用于 compact threshold 的本地上下文估算。

Provider usage anchor 只覆盖它明确覆盖的 message window。未覆盖的历史增量仍需本地估算；已有 anchor 时不能再次叠加已经包含在 input/context usage 中的 tools。

### 2.3 S3-4 请求内复用与历史覆盖（2026-12-28）

- 历史 `TokenUsageInfo.output` 兼容占位为 `0`，与实测零不可区分。没有合法 `total` 时，正 `input` 只能覆盖请求输入；只有正的合法 `output` 才能再覆盖该条 assistant，否则从该条开始估算。合法 `total` 仍覆盖该条。此规则仅用于恢复窗口覆盖范围，不改变原始响应实测零的结算规则。
- `findLatestCommittedAssistantUsage` 决定覆盖终点；`estimateMessageTokens` 从未覆盖的下标开始逐条估算，不为增量复制消息数组，不重复估算已覆盖的正文。跨异步边界需要的成员快照、选组隔离和最终 provider 投影保留。
- auto/reactive 无锚点时按本轮 continuation 入口计量候选，有锚点时判据不读目录。计量结果不是授权凭据：跨异步边界后，摘要开始时按当时作用域取候选，摘要重试复用该批候选并按每次历史重新投影；摘要返回后公告再读最新授权，不能用估算阶段捕获的闭包固定旧目录。重发子会话 Plan 提醒时，`AskUserQuestion` 可见性与 ToolSearch 公告共用该次 continuation 授权，不使用摘要前候选、独立 listing 或额外读取。空目录是有效结果；同一同步阶段的同作用域 listing 复用一次读取，显式 listing 作用域独立。不跨请求保存目录或另建缓存。

```text
原始历史安全扫描 → 当前投影 + usage 锚点 → 未覆盖后缀估算 → compact 判据
                              无锚点计量本轮候选 ────────┘
判据允许 → 取当前摘要候选 → 摘要投影 / 重试 → 重取 continuation 授权 → 保留段公告投影
```

## 3. 三个独立决策

1. **Context admission / compact threshold**：`autoCompactIfNeeded` 和 reactive compact 使用 provider usage anchor，或使用 messages + tools 的本地估算；它们决定是否需要换代历史。
2. **Output cap**：`resolveModelStepMaxOutputTokens` 只计算本步输出上限。它不能把工具定义重复算进 input，也不能替代 compact threshold。
3. **Provider overflow recovery**：只有 provider 明确返回 context overflow，settlement 才进入 reactive compact。output cap 或 composition 估算不能伪造 overflow，也不能保证 provider 一定不拒绝请求。

## 4. Cache observation

`ModelCacheObservationTracker` 是唯一的 cache prefix 比较器，状态只在主 turn settlement 写入：

1. 请求开始时冻结执行模型身份和最终 provider-visible `cachePrefix`；不可读取等待期间变化的 session selection 来归因。
2. 请求成功结算时，把本次结果的 `cachePrefix` 与同一结果的 usage 一起交给 tracker。
3. provider 完全缺少 cache 字段时，当前 `last` 和展示命中清空，结果为 unknown；不得沿用旧展示值，也不得推进 `previousFingerprint`。
4. provider/model identity 变化时只创建该 Runtime 的新比较 scope；不按多个模型保存旧 tracker，不把子 agent 或旁路请求写入主 turn observation。
5. 只有 compact summary/boundary 已持久化、history replacement 已完成之后才 reset tracker。compact 失败、取消、skip、microcompact、普通 prefix refresh 和 prompt snapshot 重建都不 reset。

## 5. Compact 安全边界与事件顺序

压缩前必须在原始 runtime entries 上完成安全扫描，顺序不能交换：

```text
raw runtime entries
  → role / call-id / tool-name / wrapper / fragment / group / closure scan
  → reject invalid or unsafe history
  → provider projection
  → measured anchor + uncovered estimated increment
  → compact group selection
  → summary request
  → durable summary + boundary commit
  → runtime history replacement
  → cache observation reset
  → prompt snapshot clear/rebuild
```

安全扫描至少校验：

- 角色属于允许的 assistant/user/system/tool 集合；
- assistant tool declaration 与 tool result 的 ID、工具名和 `modelCallWrapper` 匹配；
- ID 不重复，分片和持久化 response 的 group boundary 连续；
- deferred wrapper 和跨批次调用不被投影隐藏；
- 未闭合调用、孤儿回执、损坏声明、异名/异 wrapper 或不完整尾部不能被当作可摘要历史。

允许在途尾部的 auto/reactive 入口只能保留明确的 open tail；需要独立闭合两侧的 retry/manual cutoff 必须要求 closed tail。投影不得先解引用损坏声明再把错误交给选组逻辑。

成功换代之后：

- `postCompactTokenCount` 只使用本次 compact provider response 的 measured total；
- `truePostCompactTokenCount` 只使用本地估算；
- auto/reactive/manual 的 cache reset 统一落在 history replacement 之后；
- microcompact 只替换其安全闭合的工具结果，不制造完整 compact 的 cache reset 或 boundary 事实。

## 6. Tool result budget

单条工具结果的 token 估算统一复用现有 `estimateTokens`，不增加第二个除数或 tokenizer。预算解析优先级固定为：

```text
合法显式 maxModelTokens
  > 合法 ZCODE_TOOL_RESULT_MAX_TOKENS
  > ceil(effective maxModelBytes / ESTIMATED_TOKEN_CHAR_DIVISOR)
```

规则：

- 合法值是非负安全整数；非法显式值（NaN、Infinity、负数、小数、超出安全整数）不能关闭 guard，应回退到下一级来源。
- 显式 `0` 只关闭 token guard；`maxModelBytes` / `maxInlineBytes` 仍独立生效。
- 完整 artifact 仍可以落盘，模型只接收独立且受控的 `<persisted-output>` preview；preview 预算不等于原始结果预算。
- 普通文本、未注册兼容执行器、tool reference、structured output 和官方 CUA 路径必须共享同一预算判定。图片/文件媒体保护可以有独立媒体上限，但不能借合法媒体块绕过普通文本预算。
- 修复原因（2026-12-28）：[ToolSearch](../../apps/zcode-cli/docs/design/v2/tool/19-tool-search.md) 的字节上限约束文本而非结构化工具名。仅在 token 上限由该字节上限推导时，对其引用投影中的最终正文（含裁剪提示）估算，引用保序且仍计入展示字节；不能再把引用名和已裁掉的内容当作返回正文。显式或环境指定的正 token 上限仍检查含工具名的完整原文，纯引用也可被拒收。其他工具不继承此投影规则。
- 超预算结果拒收，不静默截断；错误正文只说明未进入上下文、估算成本、原始大小和收窄查询建议，不回显大结果。成本与预算沿用 `k tokens`，不足 1,000 token 时精确到单个 token（如 40 为 `~0.04k`，不能显示成 `~0k`），其余仍至多一位小数；不改变实际预算判定。
- 拒收必须保持失败/可恢复生命周期，不产生“成功但被截断”的历史、usage 或 checkpoint 事实。

### 6.1 S2-2 边界复核

`isModelContentBounded` 只表示工具已经为模型做过有意的内容定界，不是 token 预算豁免。序列化器仍必须先用同一个 `estimateToolResultTokens` 与解析后的 token 上限检查该结果；只有未超 token guard 时才可以保留工具的 head/tail 定界内容。超预算必须沿用可恢复拒收路径，不能因为结果已经定界就制造“成功但绕过预算”的历史。

工具结果字节上限、artifact preview 和官方 CUA 媒体保护仍按各自既有所有者执行；本条不新增第二个 estimator、预算状态或媒体队列，也不把媒体载荷字节伪装成普通文本 token。

## 7. Prompt prefix stability

Context builder 负责 prompt section 组装，model request 负责最终 provider-visible projection 和执行模型绑定：

- CLI prefix 与 stable system body 是稳定前缀；stable system 使用 `cacheControl: { type: "ephemeral", ttl: "1h" }`。
- 日期、环境、memory 和其他动态公告留在独立 dynamic system/meta-user 段，使用默认 ephemeral，不进入 stable prefix fingerprint。
- fingerprint 必须在媒体路径、能力投影、tools 和最终 messages 确定后计算，绑定本次实际执行的 provider/model identity；streaming 与 non-streaming 共用同一结果。
- fingerprint 只纳入 stable system、provider-visible tools 和规定数量的首部非-system messages；动态段和整个长历史不得意外进入指纹。
- 修复原因（2026-12-28）：同一 system 正文的缓存作用域不同，不能沿用原命中比较。稳定段的缓存标记（类型、TTL、scope）参与指纹但不增加正文 token；动态 system 的正文和标记均不参与。仅升级进程内指纹口径，不改快照格式。
- prompt snapshot 只保存合法的 system 原文与 cache marker，不保存 tools。有效 snapshot 按 provider/model identity 复用；坏记录整份拒绝，不能截去坏段再拼接。
- compact 成功提交后清除旧 snapshot；冷恢复、模型升级和 compact 后重建不得无意义地改写已经发送的稳定 system 字节。

## 8. Context Service 边界

`packages/services/src/context/contextService.ts` 和 `contextServiceWatch.ts` 只负责：

- workspace key / index generation / enablement 代；
- engine 创建、retirement、disposal 和磁盘 summary；
- watcher setup、debounce、path filtering 和 cleanup；
- 将文件变化交回 service 的 `applyChanges` 端口并发布 status。

它们可以提供索引摘要作为上游 context source，但不能拥有 prompt snapshot、cache observation、compact threshold、tool result budget 或模型 admission。跨代 watcher 必须先归还旧监听再重采样，不以新的经济学状态表补偿生命周期竞态。

## 9. 验收场景

1. provider 缺少 cache read/write 时，`ModelComplete` 不沿用旧命中；下一次真实上报仍以最近一次真实 fingerprint 比较。
2. provider 只上报 cache read/write 子集时，compact boundary 不把子集写成 measured total。
   - 即使另带 output，boundary 与 completed 仍省略 measured total，保留本地估算。历史只有 input 时本条回复仍计入后缀，已有 total 时不重算；已有锚点且未进入摘要时不读取工具目录。
3. 损坏 tool declaration、异名/异 wrapper、孤儿 result 或未闭合尾部在 projection 前被拒绝，不会生成摘要或重放孤儿。
4. compact summary 持久化或 history replacement 任一步失败时，cache baseline 不 reset；成功后才 reset。
   - 分别在 compaction part、后续提醒写入或提交后的历史替换抛错，核对原主请求观测保留。
5. explicit invalid token budget 不会放开 guard；explicit zero 仍受 byte guard 约束；artifact 只给模型受控 preview。
6. stable system、dynamic system、snapshot 和最终 provider projection 在冷恢复、模型切换、streaming/non-streaming 与 compact 后保持上述边界。
   - 冷恢复在流式、非流式主请求中均保留原 system 与标记，按当前 tools 与实际请求复算指纹；候选复用仅限当次压缩，不替代下一请求的授权与投影。
   - 两种传输分别执行冷恢复 → 切换会话模型 → 成功压缩 → 下一主请求，按模型端捕获的实际身份、messages 和 tools 逐步复算；换模和压缩后首次观测均无旧比较基线，快照只对应当前 system。
7. Context Service 的 watcher/index 代切换不创建第二份 prompt/cache/economics 状态。

本规格不替代工程验证门禁。当前 C7 变更按任务要求不运行测试、构建、typecheck、lint、架构检查、freshness 或脚本；实现回执只报告静态自审与真实未执行项。
