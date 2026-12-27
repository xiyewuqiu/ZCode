# ZCode CLI Compact 设计 v2

## 文档定位

本文记录 ZCode v2 compact 的候选设计。当前文档属于 `L1 Candidate Contract`：它明确 compact 的领域边界、状态变化、对外契约和风险，但不固定最终 TypeScript 接口、数据库表结构或事件字段全集。

实施拆分见 [plan.md](./plan.md)。

compact 阶段语义与 memory read/write path 的增量改造计划见 [compact-phase-memory-plan.md](./compact-phase-memory-plan.md)。

Compact 的目标不是简单减少 UI 中可见消息，而是在不丢失当前任务连续性的前提下，把模型可见上下文从“完整历史”切换为“断点 + 总结 + 必要恢复上下文”。因此它必须和 session、message chain、tool result、memory、hooks、rewind、file checkpoint、resume 和 trace 一起设计。

---

## 一、内部怎么做

### 1.1 核心概念

ZCode v2 应把 compact 视为 session 状态机中的一类结构化事件，而不是一个直接改数组的工具函数。

核心对象：

- `CompactBoundary`：上下文断点，表示边界之前的历史已经被 summary 覆盖。
- `CompactSummary`：模型可见的压缩摘要，承接边界之前的用户意图、文件变化、错误修复和当前任务状态。
- `PostCompactContext`：compact 后继续发给模型的活跃上下文。
- `PreservedSegment`：在部分 compact 或 session-memory compact 中保留的原始消息区间。
- `CompactMetadata`：记录触发方式、压缩前 token、被总结消息数量、保留区间、summary 来源和 trace 信息。

标准 post-compact 顺序是：

```text
compact boundary
compact summary
messages to keep
attachments
hook results
```

ZCode 保留这种顺序语义：先声明边界，再给 summary，再接原始保留消息和恢复上下文。这样 session replay、resume、UI projection 和 provider request 都能用同一个断点模型理解 compact。

### 1.2 触发路径

Compact 至少需要三类触发路径。

自动 compact：每轮模型请求前根据活跃上下文 token 估算判断。策略是给 summary 输出和后续请求预留 buffer，不等到真正满窗才 compact。ZCode 应把阈值策略做成配置化 policy，例如 `effectiveContextWindow - reservedOutputTokens - compactBufferTokens`，并记录阈值来源。

手动 compact：用户通过命令主动压缩当前上下文。手动 compact 可以附带 summary 指令，但不能绕过权限、hook、trace 和持久化流程。

局部 compact：用户在 rewind/message selector 等 UI 中选择“从这里开始总结”或“总结到这里”。这不是普通 rewind，而是把一段历史替换成 summary，同时保留另一段原始消息。

触发前必须有递归保护。compact 自身调用模型生成 summary 时，不能再次触发 compact；session memory、summary agent、subagent 等 forked query 也应根据 `querySource` 或执行上下文避免互相压缩。

#### 1.2.1 本地 token 估算合同

Provider usage 是上下文占用的权威来源；没有 usage anchor 或计算 anchor 后新增消息时，
本地字符估算统一复用 `ESTIMATED_TOKEN_CHAR_DIVISOR = 3` 并向上取整。

消息估算覆盖文本 content、reasoning，以及每个 assistant tool call 的
`name + JSON.stringify(input ?? {})`。tool call id 不计入；tool result 已由消息 content 计入。
无法 JSON 序列化的异常 tool input 仅在本地估算中按 `{}` 计算，避免预算辅助路径中断
compact 或 preflight；该降级不改变 tool 执行和持久化合同。

#### 1.2.2 长历史与安全截止（2026-12-26）

```text
Runtime 当前历史 → microcompact 投影（按来源条目写时复制）→ auto 判断 → 模型请求
原历史 → full compact 选组 / 超窗重选 / 摘要重试截断 → 摘要与保留段提交 → 替换活跃历史 → 重置主请求缓存观测
```

- `safeCutoff` 只认先声明、后消费的调用 ID；并行调用全部闭合才有切点。已闭合的 ID 可在下一批复用；重复在途 ID、孤立/逆序/重复结果或空 ID 不能组成合法的摘要请求，整次放弃切分。尚未闭合的调用只能整体留在保留段，不能靠伪造结果或重放工具补齐。
- 线性扫描取不超过预算的最后一个**同时满足配对和整组**的切点，`compactGroupKey` 同组不拆。自动、超窗和手动摘要共用安全线；手动全量不完整则跳过。手动摘要超窗重试仅能丢弃安全的旧组，保留原前缀、至多一个重试标记和至少一组正文；无法前进就终止重试。
- 缓存前缀只扫描前导 system 与最早两条非 system，不遍历长尾；首部消息沿用 §1.2.1 逐条取整，调用 ID 影响指纹但不计入估算。不能序列化的入参不阻塞观测，不把估算当实测。仅 full compact 成功替换历史后重置主请求缓存观测；普通前缀刷新、失败、跳过及微压缩不复位。
- 承接 `docs/specs/desktop-agent-evolution.md` §4.1：声明与结果都带工具名时必须一致。单次压缩的超窗重选或截断共用三次重试额度，异常和 finish 超窗同口径；普通自动重试不能重放已超窗的大请求、重置额度或重做已进入恢复/落库的操作。手动重试标记只在重试链内识别，不把同文用户输入当标记，标记本身不算丢弃数；边界仍按实际摘要请求的非前缀条目计数。
- 验收：同 ID 异名的结果不能闭合调用；长历史连续超窗至多追加三次重选，失败不提交边界。空白 `<summary>`（包括只留下开标签）不可用来替换历史；有正文的未闭合摘要仍按原规则保留。
- 只有 assistant 可以声明调用，只有 tool 和兼容的带调用 ID 的 user 可以回执。错误角色、畸形声明或非法保留段都不能被忽略为普通文本；无安全正文时不单发 system 前缀，原历史整段保留。超窗重选仍按闭合组边界回退，手动截断后的待发送尾段也必须闭合。
- 前缀指纹同时区分声明 ID、回执 ID 与工具名；异常入参只降级该参数的指纹，不抹掉同批其他调用的身份。回执的 ID 和名称不增加正文 token 预算。
- 只剥离连续的前导上下文；正文中途的 system、旧版 reminder 形回执、续写提示和用户输入都属于原轮。带 `toolName` 或工具包装但无 ID 的消息不是普通文本，声明和回执的包装应一致；调用未闭合时不压缩该轮。一个响应的 `compactGroupKey` 只能对应一串连续的 assistant 分片（中间可含工具回执、输入和附件）；跨其他响应重现时无法映射到持久化轮，跳过切分和微压缩。
- `Partial` 的近期保留与自动、超窗共用安全切点，至少留最后一组；显式要求保留的组数是下限，不足时跳过，不能为凑摘要少留一组。部分摘要超窗只能把完整组移回保留段，不能截掉未总结的旧组。选组后前缀、摘要正文、原样保留段拼回必须与输入顺序和内容一致。
- 超窗初选、重选和手动重试必须在按组构造 provider 投影**之前**验证完整历史；损坏的并行声明、异名回执或非连续分片不参与估算。按缺口从最近组倒数，已够用不再投影更早的长历史，最终仍向前退到闭合组边界。保留段的 Read 视图同样核对分片键，不能用不可信的旧正文压掉补回。
- Runtime 先按原始条目检查声明、分片和回执，再做微压缩投影；非法历史跳过，不为生成跳过事件而再次渲染坏消息。扫描只读视图时每个位置取一次，配对回调拿到该次声明与回执，不能回查已变更或仅支持 `at` 的来源。调用名空串按原始 provider 名称保留，Runtime 缺失名称、损坏的包装或空 ID 不得进入投影。
- 超窗重选只按本次摘要覆盖的组估算；缺口过大时最多移动到仍能生成摘要的位置，至少留两组摘要正文。手动截断不估算必留的最后一组。保留段内含工具引用或媒体的混合结果不能靠其中一段说明文字证明完整 Read 正文。嵌套或多重落盘外壳不作为单一恢复凭据，仍需补齐本次预算的匹配引用。
- 长历史重复压缩只省掉**新增**的同源同文副本，不改保留段和用户原文。相邻同路径同类型同正文的指令文件只注入一次；计划只与保留段最新计划比较；治理重述与本次 SessionStart 相同时仅在最后追加一次。文件仍经权限判定和重读，只在保留段已有同路径的完整相邻调用说明和同文结果时复用，不按单条正文去重。不同来源、路径、版本、半对或真实重复输入不得合并。回执即使复用同一个对象，也按出现位置写回微压缩结果。

```text
当前历史 → Runtime 按响应分组和有序配对 → 摘要 / 原样保留段
  → 合并本次恢复附件（先去重）→ 同一份附件计量、随摘要提交、替换活跃历史
```

#### 1.2.3 超长工具结果的模型投影

```text
执行器 → 已预算的模型内容 / 序列化预览 → Runtime 沿用原投影 → 每次调用一条回执
       → 缺投影的兼容结果 → Runtime 按注册工具预算判定 → 原文或不含正文的成本提示
本步声明 → Runtime 结算按 ID 和目标名核对 → 同步提交已匹配回执 → 逐项持久化及恢复锚点
  → 全部闭合才可继续模型请求；冲突或缺失则保留真实 sibling，停止本轮，不伪造补齐
```

- 主循环在结算之前已经按声明顺序归并流式和批量结果。结算仅接受本步声明的首条匹配回执；同一份结果用于历史、状态机、Hook、用量和持久化。验收：三路并行中间一项缺失或异名，另外两项各落一次，错误项不写成功锚点，不能发出下一次模型请求。失败回执没有显式投影时，过长错误按既有错误头尾规则缩短，冷恢复重放同文，UI 保留原错误。
- 流式回执的外层调用 ID、结果 ID 与原工具名必须同时匹配；`partID`、输入和执行结果整体选取。只有错配回执也代表已尝试执行，不能把该项退回批量执行，按缺失真实回执处理。
- 归并时先核对本步声明 ID 和原工具名，再占用该 ID。流式结果在先、批量结果在后；异名先到不抢位，异名迟到或同名重复都不能覆盖首条匹配结果。验收：下一次请求与冷恢复均只含首条匹配正文，其他并行项顺序不变，每项只生成一次提交与恢复锚点。
- 标准 artifact 外壳要有相符的路径、原大小和闭合标签；预算提示要在同一条完整标记中包含匹配字段。预览里散落的大小、半截标记和同路径旧大小不算证明。标准十进制/紧凑格式和既有预算后缀不追加第二份提示；无有效单行路径只补大小及收窄建议。

- 执行器拥有持久化与显式模型投影。Runtime 不二次裁剪已有投影，不重建原始正文，不改结构化块；已截断的纯文本缺提示时补一次原大小，只有真实的 artifact 路径才能作为恢复引用。没有落盘凭据不宣称可从文件恢复。
- 兼容结果没有投影时，批量回填复用工具的 `maxModelBytes` 和既有单结果 token 预算解析规则。`maxModelTokens: 0` 关闭 token 守卫，不取消独立的 UTF-8 字节上限；缺少工具预算时沿用 100,000 字节兜底。等于上限放行，任一超限都不回显正文或片段，保留调用 ID，说明成本与超限项，提示缩小只读范围并在重试前核实副作用。序列化失败也要闭合原调用，不执行工具、不更改执行事实。
- 验收覆盖同批不同工具预算、字节和 token 各自临界值、多字节内容、禁用 token 守卫、已有预览和结构化块、无文件的截断提示及不可序列化结果。

#### 1.2.4 计量与提交前校验（2026-12-27）

```text
原始历史 → 有序配对检查 → 选组和投影 → 本地估算（策略、重选及压缩前后窗口）
已提交 assistant 的有效 input / total → 窗口基准 + 未覆盖消息的估算增量 → 压缩阈值
摘要请求本身的 usage → 可核实总量 → postCompactTokenCount / 手动回合 tokenCount
```

- 仅缓存读写不能证明输入窗口。找不到有效锚点时重估消息和工具面，不把 cache 之和当输入，不向有效锚点重复追加工具面。保留历史 `total` 兼容；日志分别标注估算增量与锚点实测，读写依该条 `cache.reported` 独立判定，旧记录只认正数，不能借用最近主请求的计数。
- `preCompactTokenCount`、`truePostCompactTokenCount` 是窗口估算。摘要总量只取有效 `totalTokens` 或同时报告的 `inputTokens + outputTokens`，不计第二遍缓存；缺报不填 `postCompactTokenCount`，明确上报零则保留。手动命令跳过或没有可核实总量时 `tokenCount` 为 0。跳过不能替换历史或清除主请求比较基线。
- 压缩 span 的 `output_tokens` 只取本次成功摘要实际报告的输出，不能用输入加输出、压缩后窗口或跳过时的 0 占位。`tokenSource` 描述阈值基准的来源，`estimatedIncrementalTokenCount` 单列本地增量；超窗日志和 span 使用同一个决策值。验收：输入 70、输出 8 时边界总量是 78、span 输出是 8；只给缓存计数或跳过时不写输出。
- 自动和超窗入口在渲染工具声明之前检查原历史。未知角色、两端相同但不在协议内的包装、同一 `compactGroupKey` 分片间重复声明同一 ID 均不安全；摘要、重试、微压缩和 Read 恢复共用判断。另一响应仍可复用已闭合 ID。验收涵盖损坏保留段、额外分片、无副作用跳过。
- 缺投影且未注册预算的兼容回执也按 100,000 字节和同一 token 解析器（含环境覆盖）判定。非法限额不能放开守卫，只有合法显式 token 零可以关闭该项。验收：环境上限等值放行、超一 token 拒收、显式预览不重算；UTF-8 字节守卫独立有效。

### 1.3 执行流程

一次 full compact 的内部流程应是：

1. 从当前 session projection 中取最近 compact boundary 之后的 active messages。
2. 执行轻量压缩或预算裁剪，例如 tool result budget、microcompact、snip。
3. 判断是否满足 compact policy；手动 compact 直接进入执行。
4. 运行 `PreCompact` hook，允许追加受控 summary 指令或阻止 compact。
5. 构造 summary prompt。summary prompt 要求只输出文本；回复仍带工具调用时，按下文「摘要文本的选取」处理。
6. 调 provider 生成 summary，并把 prompt-too-long、网络中断、无文本输出等失败归一化。
7. 创建 `CompactBoundary` 和 `CompactSummary`。
8. 生成 post-compact 恢复上下文，例如最近文件、plan 状态、已加载 skill、agent 状态、MCP/tool 声明、session start hook 结果。
9. 写入 session event store，并刷新 UI projection。
10. 运行 `PostCompact` hook，记录 telemetry，清理已失效的缓存。

业务 core 只表达这些状态转移和意图。模型请求、文件读取、session 存储、hook 子进程、网络和日志都必须通过 adapter 完成。

#### 摘要文本的选取

- 摘要请求只跑一轮。回复里的工具调用不执行，也不进入历史；运行时记一条 info 日志（`compact.summary.tool_calls_ignored`，带工具名），然后按文本继续。
- 回复有多个文本块时，选最后一个含 `<summary>` 的文本块；都不含时，选最后一个文本块。空文本块也算一个文本块。流式结果和非流式回退用同一规则；结果没有分块信息时，用整段文字。
- 只清洗选出的这一块：去掉第一个 `<analysis>…</analysis>`，把第一个 `<summary>…</summary>` 换成 `Summary:\n<内容>`。`<summary>` 被拆在两个文本块里时，只用含开标签的那一块，这块没有闭标签，标签原样保留。
- 回复带工具调用时，选出的块必须有摘要：有成对的 `<summary>…</summary>`，或有一行以 `<summary>` 开头（先去掉第一个 `<analysis>…</analysis>` 再判断）。没有时按清洗后为空处理。原因：模型常先说一句（例如 "Let me read the file first."）再调用工具，这句话不是摘要，接受它会用一句话替换整段历史。没有工具调用的回复不做这项检查。
- 清洗后为空（包括回复里没有文本块、只有工具调用）时，压缩失败，错误是 `Failed to generate compact summary`（可重试）。auto 在同一次压缩内最多尝试 3 次；手动压缩和 reactive 只尝试 1 次。

### 1.4 Summary 内容要求

Compact summary 应稳定覆盖这些信息：

- 用户的显式请求和约束。
- 已做过的关键决策、方案取舍和当前假设。
- 涉及的文件、代码位置、接口和数据结构。
- 已发生的错误、失败原因、修复方式和用户反馈。
- 当前任务进行到哪里，下一步应该接什么。
- 仍未完成的待办和不应再重复尝试的路径。
- 对后续 agent 有用的环境、权限、模式和工具状态。

#### 治理约束必须 pin，不能只靠摘要模型自觉（2026-12-22）

背景：arXiv 2606.22528「Governance Decay」实测——约束在完整上下文里时违规率 0%，经过有损压缩后
升到 30%（某些模型 59%）；**约束幸存进摘要时仍为 0%，被丢弃时 38%**。也就是说「把约束写进摘要
prompt 并请模型逐字保留」只是概率事件，不是保证。

因此本仓库的边界必须写死：

- **权限规则不进消息序列，因此天然免疫**：`needsApproval` / `alwaysAsk` /
  `requiresUserInteraction` 只存在于 ToolEntry capability 与 PermissionService，走请求的 `tools`
  段（`tool/registry.ts`、`adapters/src/model/tool-transform.ts`），压缩只作用于 messages。
  任何「把权限规则写进 prompt 以求保险」的改动都是**倒退**，禁止。
- **hook 注入的约束必须进入 post-compact 重注入清单**：`hook_context` 与 `tool_hook_context` 是
  `kind: "attachment"`，`isContextPrefixEntry` 对其返回 false（`agent/message-history.ts`），
  因此会进入摘要序列。它们此前不在 `RESTATED_SOURCES`（`runtime/methods/context-refresh.ts`）
  里，压缩后唯一补偿是重跑 SessionStart hook，且只匹配 matcher 命中的那些。现在要求：
  compact 前的 `hook_context` / `tool_hook_context` 若在保留段中缺失，必须原样重述。
- **AGENTS.md / 项目指令 / MEMORY 已有多重 pinning**（leading full block + 下一次请求 delta/full
  + 摘要期重读磁盘），保持不变；不要为了「更保险」再加一条重复通道。
- 摘要 prompt 里「standing operating instructions 逐字保留」的要求保留，但**它是补充、不是保证**：
  不能因为 prompt 写了这句就省掉上面的结构性重述。

Summary prompt 可以要求模型先写内部分析块，但进入 post-compact context 的内容必须是清洗后的 summary。ZCode 不应把 summary agent 的草稿推回主上下文。

### 1.5 Microcompact 和 full compact 的边界

Microcompact 只处理局部上下文压力，不应等同于 full compact。

可选策略：

- provider-neutral local microcompact：对旧 tool result 做 provider-visible 内容清理，只保留占位符、原始大小、tool id 和可追踪 artifact/session 引用；不修改原始 transcript、tool part 或 workspace checkpoint。
- time-based local microcompact：长时间 idle 后如果 provider cache 预计过期，可主动清理旧 tool result，减少下一次请求重写成本。
- pressure-based local microcompact：当活跃上下文超过 microcompact 阈值但还没到 full compact 阈值时，先清理旧 tool result，避免过早生成有损 summary。
- provider-specific cached microcompact：只有 provider adapter 明确声明支持时，才使用 cache edit/reference 删除服务端缓存中的旧 tool result；它是可选优化，不是 ZCode 的主路径。

Microcompact 不应创建 full `CompactBoundary`，除非它真的改变了可恢复消息链。它需要自己的事件类型或 metadata，避免 resume/rewind 把它误解成历史断代。

Local microcompact 是请求前的 active-context projection。它可以替换当前内存中的
provider-visible tool result 内容，但不能删除 session store 里的原始 tool part；
resume 后可以再次按同一 policy 投影。成功时应写 `microcompact_boundary` 等价事件，
记录 trigger、strategy、pre/post token estimate、cleared tool call ids、kept tool
call ids 和 traceId。该事件只服务观测和 UI，不参与 full compact active-chain 截断。

#### 1.5.1 长历史结果节省与恢复（2026-12-26）

- Runtime 在 full compact 判断前默认启用现有压力/闲置策略，`compact.enabled: false` 或 `microcompact.enabled: false` 明确禁用。默认保留最近五个候选批次；最后一批完整保留。只替换确实变短的结果，整次节省必须为正且达到 `minTokenSavings`，不满足时不提交、不发事件。节省量是投影前后同口径的本地估算，不是 provider 用量。
- 按调用所属批次而非结果到达顺序保护并行调用。近期批次内同一目标工具、成功、纯文本完全相同的旧副本可折叠，保留最新正文；不跨会话缓存、不合并不同调用 ID、不动附件、错误（默认）、工具引用及媒体等结构化结果。已折叠条目不再清理。旧的标准 `<persisted-output>` 只移除预览，保留原大小和完整引用；非标准引用或截断提示不猜测改写，不建议自动重做副作用。
- 回写按本次投影的来源条目定位，不按跨批可复用的 `toolCallId` 全局替换。首次改动之后的 assistant 用量锚点已覆盖旧内容，只让活跃副本失效；之前的锚点可继续估增量。无写入时原样复用历史，不做整段深拷贝；会话存储的原件、用量和调用关系不变。
- `Read` 正文清理后，若该文件最新实际读取已无可见正文，Runtime 只把对应 `Read` 视图标成 `isPartialView`；之后同范围读取不得返回 `file_unchanged` 指向空占位，写前仍需完整读取。后续真实读取、Edit/Write 记录不降级，失败和 `file_unchanged` 不构成新视图。full compact 补回排除项也只认配对且有正文的保留读取，不按跨批 ID 猜测。
- 同一 `compactGroupKey` 的连续 assistant 分片按同一批保护。`file_unchanged`、空输出、拒收/截断通知、不完整或嵌套的落盘外壳不占候选名额、不折叠，也不能充当完整 Read 正文。标准落盘引用缩短后不再充当正文。相对路径按 Runtime cwd 解析，绝对路径沿用 Read 的规范化规则，最新成功正文优先；只有本次被替换的 Read 才能触发降级，旧占位不能覆盖后续 full compact 补回的视图，降级不改变读取时间或最近使用顺序。
- 长历史投影的临时内存：多块消息累计非空块长度（含 reasoning 和原有双换行），每条消息仍只取整一次；不拼接整段正文用于估算。微压缩按投影位置读原声明，回写时顺序核对每次回执的来源，不能按对象或 ID 全局替换。超窗初选不提前克隆整份默认候选，摘要计数只看连续前缀后的长度；未闭合、同键和非法尾段的校验不因省内存省略。
- 回归覆盖并行交错、同组跨界、重复 ID、非法配对、摘要超窗无进展、默认启用与显式关闭、重复正文、可恢复引用、零收益、读取状态和压缩后的用量重估。用例源码不代表执行通过。

```text
Runtime 只读投影 → 正收益且配对完整 → 追加 microcompact_boundary（失败保持原状）
  → 同步替换活跃历史和本轮输入 → 按配对结果降级共享 Read 视图 → 下一次请求
full compact 保留段 → 同一配对与正文判定 → 排除仍可见的 Read → 受权限约束的文件补回
```

### 1.6 Session memory compact

如果 ZCode 引入 session memory，应把它作为 compact 的一种 summary 来源，而不是绕过 compact 机制。

流程上可以先尝试 session memory compact：

- 等待正在进行的 memory extraction 完成。
- 校验 session memory 文件不是空模板。
- 根据 `lastSummarizedMessageId` 计算已被 memory 覆盖的消息。
- 保留最近消息，避免只剩 summary 而丢失现场。
- 如果压缩后仍超过阈值，回退到传统 summary compact。

这条路径仍然要产出相同的 `CompactBoundary`、`CompactSummary` 和 post-compact projection。

### 1.7 持久化和恢复

Compact 必须进入 append-only session log。不能只改内存数组，否则 resume、continue、SDK 和后台任务会看到不同历史。

持久化要求：

- `CompactBoundary` 是 message chain 的逻辑断点。
- boundary 之前的消息在 active chain 中应被 summary 覆盖。
- 如果 compact 后保留了一段原始消息，必须记录 `PreservedSegment`，用于 replay 时把保留段重新接到 summary 或 boundary 后面。
- compact 前的 session metadata、title、tag、mode、worktree state 等不能因为裁剪历史而丢失。
- replay 时应优先构建 post-compact chain；只有 relink 元数据损坏时，才进入保守兜底。

relink 失败时选择不 prune，避免因为边界元数据损坏导致历史不可恢复。采用这个保守原则时必须打结构化告警，并把异常归入同一个 `traceId`。

### 1.8 清理和缓存失效

Compact 后这些状态通常需要清理或重建：

- read file cache 和文件内容状态。
- nested memory / instruction cache。
- system prompt section cache。
- microcompact 的 tool id 状态。
- permission classifier 的短期缓存。
- provider prompt cache break detector 的 baseline。
- context collapse 或其他上下文投影状态。
- session message cache。

清理逻辑要区分主线程和 subagent。subagent compact 不应清掉主线程共享的模块级状态。

---

## 二、对外要求和可能的副作用

### 2.1 对用户的行为承诺

ZCode 对外应把 compact 描述为：

```text
清理旧对话历史，但保留一份可继续工作的上下文总结。
```

用户需要能理解三件事：

- compact 后模型主要依赖 summary，而不是逐字旧历史。
- compact 后 UI 可以继续展示历史，但展示历史不等于模型仍能看到历史。
- compact 后 rewind、resume 和 file checkpoint 的可用范围可能变化。

手动 compact 应允许用户提供额外总结要求，例如“重点保留测试输出、文件路径、失败原因”。这些要求应进入 `PreCompact` 指令合并流程，并记录到 compact metadata 中。

### 2.2 对 SDK / TUI / CLI 的事件要求

Compact 必须对外发出结构化事件，而不是只输出一段文本。Core 是 compact 生命周期的事实来源，不能提前把 TUI/ZCode app-server 文案写进事件；它只发布 `status`、`trigger`、`phase`、`compactReason`、`display`、token 统计、boundary/summary id 和失败原因等机器可读字段。

至少需要：

- `compact.started`
- `compact.progress`
- `compact.boundary.created`
- `compact.summary.created`
- `compact.completed`
- `compact.failed`

事件应包含 trigger、sessionId、turnId、traceId、pre/post token 估算、summary 来源、是否保留原始消息区间、失败原因和是否可重试。

SDK 消费者需要能识别 compact boundary。TUI 消费者需要能在视觉上标记“这里发生了压缩”。CLI 非交互模式需要把 compact 结果写入 transcript，并返回可机器解析的状态。

Compact timeline 的显示规则属于客户端投影：

- TUI 根据 `status + trigger + display` 从自身 copy registry 渲染分隔线文本和状态行。
- ZCode app-server transport 根据同一结构生成 timeline metadata，供客户端识别 synthetic timeline；若外部兼容协议要求纯文本 fallback，该文本只能在 transport/client 层生成，不能来自 core payload。
- Session store 可以保留旧版本写入的 `timelineText` 用于兼容历史数据，但新写入的 compact timeline part 不再持久化渲染文案。
- Replay 时优先使用结构化字段恢复 timeline；旧历史缺少结构化字段时，才允许读取 legacy `timelineText` 作为兜底。

### 2.3 对配置和权限的要求

ZCode 自有配置和环境变量必须使用 `ZCODE_` 前缀。

建议配置项：

- `autoCompactEnabled`：是否启用自动 compact。
- `compact.maxSummaryOutputTokens`：summary 输出预算。
- `compact.bufferTokens`：自动 compact 触发 buffer。
- `compact.maxConsecutiveFailures`：自动 compact 失败熔断次数。
- `compact.preserveRecentTokens`：session memory compact 或 partial compact 的最近上下文保留量。

调试和运维 override 不声明环境变量入口，优先使用 config file、CLI/session override 或测试注入。新增 `ZCODE_` 环境变量必须先补齐 spec，明确用途、优先级、错误行为和测试覆盖。

权限上，compact 自身通常不是危险操作，但它会触发 provider 请求、hook 执行、session 写入和可能的文件读取恢复附件。因此它的副作用范围至少包括 `network`、`workspace`、`session-storage` 和 `user-visible-state`。

### 2.4 对 rewind 的影响

Compact 对 rewind 有直接影响。

Conversation rewind 依赖可选择的 user message 和当前 active message chain。Full compact 后，compact 前的 user message 通常不再在 active chain 中；即使 UI 仍保留 scrollback，模型上下文和 message selector 也应以最近 boundary 后的投影为准。

File rewind 依赖 user message UUID 对应的 file history snapshot。如果 snapshot 的锚点消息已经被 compact prune，resume 后可能无法从 active chain 中恢复这个 checkpoint。ZCode 需要明确策略：

- compact 前的 file checkpoint 是否继续出现在 UI 中。
- 如果显示，是否只能恢复文件，不能恢复对话。
- 如果不显示，是否提供“历史 checkpoint 已被 compact 覆盖”的解释。
- partial compact 是否要把 checkpoint metadata 迁移到 boundary 或 summary 上。

默认建议：compact 后只承诺 rewind 到 compact boundary 之后的消息。compact 前的 checkpoint 可以作为高级恢复能力保留，但必须标注风险，不能假装是完整 conversation rewind。

### 2.5 对 resume / continue 的影响

Resume 应恢复 compact 后的 active chain，而不是完整旧历史。否则 compact 会在当前进程有效、重启后失效，导致 token 爆炸和行为不一致。

因此：

- session replay 必须识别最后一个 `CompactBoundary`。
- boundary 前历史默认不进入 active provider context。
- summary 和 preserved segment 必须足够恢复当前任务。
- 如果 preserved segment relink 失败，可以保守加载完整历史，但必须记录告警并尽快触发二次 compact 或提示用户。

### 2.6 对模型行为的副作用

Compact 的主要收益是降低 token 压力，但副作用是信息损失和语义漂移。

可能问题：

- summary 遗漏用户限制，后续 agent 违背旧约束。
- summary 把未完成任务写成已完成。
- 文件路径、代码片段、错误原因被概括过度。
- 旧 tool result 被 microcompact 清空后，模型无法复查原始输出。
- summary 引入不存在的事实，导致后续实现跑偏。
- compact 后 prompt cache 失效，下一轮请求成本和延迟上升。

缓解要求：

- summary prompt 必须强调用户显式要求、文件路径、错误修复和当前工作。
- compact 结果要保留 transcript 路径或 artifact 引用，让 agent 能主动查旧历史。
- 关键 tool result 应进入 artifact/storage，而不是只靠 summary。
- compact 后第一轮应可观测，包括 token、cache、summary size、是否马上再次触发 compact。

### 2.7 对 hooks、memory、skills 和 tools 的副作用

Compact 会刷新一部分上下文状态，因此会影响周边功能。

Hooks：`PreCompact` 可以修改 summary 指令或阻止 compact，`PostCompact` 可以做通知和审计。hook 失败不应破坏 session log，一定要有结构化错误和用户可见提示。

Memory：compact 会让旧消息离开 active chain。memory extraction 需要知道哪些消息已经被 summary 覆盖，否则会重复总结或漏总结。

Skills：已调用 skill 的关键内容需要在 compact 后重新注入，或者用更轻的 invoked-skill attachment 保留。不能每次 compact 都无界重发所有 skill 内容。

Tools：deferred tool schema、MCP instructions、agent listing 等不能只依赖旧历史；compact 后必须由
model request tools 或明确的 delta attachment 重新声明，否则模型会丢工具上下文。

### 2.8 对观测和测试的要求

Compact 必须具备可诊断性。

观测至少覆盖：

- 触发来源：auto、manual、partial、reactive、session-memory。
- compact 前后 token 估算。
- summary 输入 token、输出 token、cache read/create token。
- 被总结消息数量、保留消息数量、附件恢复数量。
- 是否连续 compact 或 compact 后立刻再次超过阈值。
- 失败原因、重试次数、是否触发熔断。
- compact boundary 与 replay/relink 的一致性。

测试至少覆盖：

- 自动阈值触发和关闭配置。
- 手动 compact 自定义指令。
- compact 期间 summary 请求 prompt-too-long 的重试。
- session memory 可用和不可用的回退。
- partial compact 两个方向的消息顺序。
- compact 后 rewind 只看到合法范围。
- compact 后 resume 不加载被裁剪历史。
- preserved segment relink 成功和失败兜底。
- subagent compact 不清理主线程共享状态。

### 2.9 设计原则

Compact 是有损操作，但不应是不可观测操作。

ZCode v2 的基本原则：

- 有损边界必须显式进入 session log。
- 任何跨进程、跨恢复、跨 SDK 的 compact 结果都必须有 runtime schema。
- UI 展示历史和 provider active context 必须分层，不允许混淆。
- Rewind 能力必须基于 active chain 和 checkpoint metadata 明确声明范围。
- Compact 失败默认向上冒泡到有能力处理的层；只有可恢复、可重试或可降级时才捕获。
- 所有 compact 子任务都必须继承同一个 `traceId`。
