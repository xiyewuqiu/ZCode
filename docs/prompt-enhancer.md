# Prompt Enhancer

上下文感知的自适应多跳代理式提示词增强服务（V2）：在发送前将草稿重构为可直接执行的高质量指令，保持可编辑与用户主导，绝不自动发送。

## 服务契约

- `IPromptEnhancerService`：
  - `enhance(request)`：发起一次增强，经 `onDidEnhanceEvent` 按序推送 `started` -> zero or more `progress`（阶段/跳数/工具检索进度）-> `delta`（真流式增量文本）-> `done`（含权威正文与检索引用摘要 `metadata`）或 `error`。
  - `cancel(requestId)`：主动取消并中止底层的工具循环与模型流请求，发出 `{ type: "error", message: "cancelled" }`。
- `PromptEnhanceRequest` 包含 `requestId`、`workspacePath`、`draft`、可选 `mode`（`"auto" | "fast" | "deep"`）、`focusFiles`、`selection`、`recentMessages`、`gitSummary`、`enhancerModel`、`locale`、`diagnostics`、`uncommittedDiff`。
- **分屏与工作区隔离**：以发起增强的输入框为准，通过通用 `resolveWorkspaceServices` 按 attachment 所属项目目录、`workspaceIdentity?.trim() || workspacePath` 与当前连接解析服务，**不以索引路由或索引能力作为增强准入**。增强、Git 和文件操作使用 `worktreeCwd || workspacePath`，不从身份反解覆盖。明确的本机分屏不借用同路径远端，远端断连不改发本机。只附加身份和实际路径都匹配的 Git 现场。取消发往原服务，切换目标不重放请求。
- **共享 emitter 的请求隔离**：`onDidEnhanceEvent` 是共享事件流，消费者必须同时校验闭包中的活动 `requestId` 与 `event.requestId`；不能把另一请求的 `delta/progress/done/error` 应用到当前草稿。`enhance()` 的 reject 也绑定原请求，迟到的旧请求 reject/done 只能被丢弃，不能取消、失败或提交新请求。Host/CLI 清理活动表时必须按请求 owner 身份校验，迟到 finally 不能删除新请求。
- **订阅代**：共享运行器、单个 RPC 通道和 E2E 合成服务都按回调身份只保留最新订阅；一帧最多交付一次。旧退订句柄不能摘掉新订阅，重订阅不能认领之前已排队的帧。验收时让排在前面的监听器在 `started` 内重订阅下一位并释放旧句柄；该回调应跳过本帧、从下一帧起只接收一次。最新订阅释放后，再次增强不能触发残留回调。
- **索引状态契约**：增强编排将索引不可用现场区分为 `index_disabled`（用户未启用）、`building`（首建尚无可用数据）、`partial`（索引覆盖不完整，包括预算截断后增量删至零行）、`unavailable`（引擎或状态读取失败）、`empty`（已启用但当前没有索引数据）。完整 ready 索引不写该可选状态字段；旧 Host 缺少状态接口时按未知处理，不把空结果冒充“仓库没有命中”。
- **无索引同轮回退**：上述五种状态都必须在同一轮上下文中给出可执行回退：若宿主提供文件工具，按 `Glob → Grep → Read` 直接探索；否则保留五工具注册不扩容，已知路径使用 `read_symbol_slice` 直读，未知事实明确标记未验证并禁止编造引用。回退说明只影响探索指令，不绕过最终 `guardEnhanceCitations`。
- **授权代与证据复核**：Host 在请求内固定当前工作区开关代，CLI 沿用原代 facade。每次实际调用生成器前（含 fast、首跳、纯直读后的下一跳、补读和最终无工具合成）在进度回调之后复核，终稿守卫前再复核。`partial` 的清单也是索引产物，不能因已经降级就停止检查；本轮一旦失权不重新借用。关后重开视为原索引不可用，不把新代的 ready 当作旧证据的授权。已发送的请求不能撤回；后续请求不能重发旧种子、地图、历史、工具正文、模型复述或补读提示中的索引事实。独立直读的工具配对、用户选区与现场保留，并按实际可见行重新建立引用权限。失权时没有返回有效行的切片只保留调用配对，不把旧清单中的路径通过失败参数或错误回显带到下一跳；跨跳重复的工具 ID 不能替另一跳证明读取成功。

```text
请求 owner → 冻结工作区、授权代 → 收集证据 → 每次生成前复核 → 工具/撰稿
                                           └─ 失权 → 清除索引历史与引用权 → 仅使用现场和可用的直读
  → 终稿复核与引用守卫 → done.metadata.indexStatus → 当前草稿的对比入口和证据提示
```

- **验收场景**：分别在首个 drafting、纯切片返回后、已收到 partial 线索后以及最后无工具撰稿前撤权或关开。若生成前复核发现 partial，且该次降级进度监听器又撤权，当前跳也不得发送清单。检查下一次生成的完整消息、保留的切片行、每种降级状态各一次进度与最终引用计数；不要只核对最终文本。Desktop / Web 对比入口直接显示本轮降级原因而非仅显示策略，对比面板保留策略并说明证据限制。降级本身不证明发生过直读，未读文件不得说成已验证；旧端缺字段不推断，切换草稿、还原或关闭对比清除提示。CLI 仅将降级说明写入 stderr，stdout 只含一次权威终稿。
- **撤权后的直读回放**：Host 在等待模型选择前固定开关代。失权重建历史时，工具调用只保留配对 ID、工具名和经直读证实的参数；成功切片使用工作区相对路径和实际返回的行区间，不重放原路径中被消去的目录、超出文件的请求行号或旧调用附带的提供商回放数据。验收：以 `old/../live.ts:2-20` 请求只读到第 2 行，连续从 ready 降为 partial 再关闭；两次生成均只保留 `live.ts:2-2` 的配对和正文。
- 统一服务实现：`apps/zcode-cli`（TUI `Ctrl+P` / `/enhance`、`zcode --enhance`）与 Host 共用共享核心编排器，不再维护漂移的独立增强提示词副本。

### 交付边界与验收（2026-12-27）

```text
原代准入 → 可选外部资料 → 原代复核 → 种子查询 → 逐跳复核与生成
  → 候选守卫 → 末帧预览 → 复核并按需重做守卫 → 同一请求的 done
```

- 外部资料等待期间撤权或关开：不向新代派发原请求的种子查询，保留用户现场、显式外部资料与直读。状态探测失败按 `unavailable` 回退；身份矛盾、断连、取消不能作为普通检索失败吞掉。失权后不轮询等恢复、不更换模型、不递归增强。
- 已有 `partial` 清单，下一跳状态变为无行的 `building` 或 `empty`：移除清单和模型复述，后续即使转为 `partial` / ready 也不恢复旧线索。核对每次模型收到的完整消息、同一状态仅一次进度、终稿引用和 `metadata.indexStatus`。同批多个 `indexMiss` 有命中时仍可提供未验证清单，不能据此覆盖无行的权威状态。
- 末帧 `delta` 监听器同步撤权：不重发模型请求，`done` 用原始候选按余下证据重新裁决；旧文件区间、URL、符号和模型命中标记不能留存。取消仍只发一个 `error`，没有 `done`。已明确返回 `usedRerank:false` 的可用查询保留 false，未观测或作废的结果不补造使用记录。
  如果末帧先触发 `empty`、`building` 或 `unavailable`，对应的降级进度监听器再同步关闭索引，也必须在 `done` 前复核原代：先后各报一次降级，最终 `metadata.indexStatus` 为 `index_disabled`。仅新降级通知触发复核，状态不变或已禁用即停止，不轮询恢复。

## 自适应双档 Agentic 检索与真流式输出

- **Fast-Path**：针对短且指向明确的局部草稿，直接结合本地混合检索（FTS5 + Trigram + 向量 + Call Graph）、`getRepoSymbolMap` 与最近历史变更摘要一次完成高质量改写（低延迟首包）。
- **Agentic Multi-Hop**：针对复杂、跨模块或概念模糊的需求，在增强阶段赋予只读检索工具集（`search_symbols`、`trace_references`、`read_symbol_slice`、`get_repo_map`、`search_git_lineage`），允许最多 4 轮自主下钻核实真实路径、函数签名、调用方与历史约束，随后进入最终撰写阶段。
- **真流式**：底层 `workspace/generateText` 支持真流式增量通知（`stream: true`），模型侧基于 `model.streamText` 实时下发 token 增量；不兼容旧服务端时平滑降级为单包完成，不再硬切分假切片。
- **自适应输出结构与严格事实约束**：不再对所有长草稿强制套用僵化的固定四段中文大标题，而是依据任务类型（Bug 修复、特性开发、架构重构、调查问答）输出结构清晰、可直接执行的规范/提示词；系统指令严禁虚构任何未在现场输入或工具检索结果中出现的路径、符号或行号。

## 增强期间的输入框行为（M6：单次透明改写）

对齐 Augment 的交互模型：**增强期间输入框正文逐字不变，完成后一次性写入**。

- 流式 `delta` 只累积在 UI 状态机里，服务侧按 ~16ms 合并成帧，UI 侧再按一帧节流后进入 Composer 上方的**只读预览浮层**（`pointer-events-none`，不抢焦点与选区），正文与进度时间线都在那里展示。预览正文超过可见高度时显示最新一段，不能让新内容一直落在裁剪区外。
- 旧实现每个 delta 都 `setText`，而 `setText` 会清空并重建整棵 Lexical 文档，20k 字时是 O(n²) 同步重排——这是长文本增强卡死的根因，已移除。
- `done` 只做一次 `setTextWithPluginMentions` 写入（一次增强 = 一步撤销），保留 plugin mention 节点。
- `Esc` / 停止按钮取消时用增强前的草稿快照恢复：优先 `editorStateJson`（`restorePersistedComposerDraftIntoInput`：setEditorStateJson -> setMention -> setText），mention 节点逐字还原。弹层、候选菜单未消费的 `Esc` 只取消当前分屏的增强，不能同时停止正在执行的会话。增强和还原记录绑定发起时的草稿代；即使工作区、草稿地址和文本相同，重开后的新草稿也不接收旧请求结果。
- 流式期间不再用"期望文本"比对判定用户接管：此时编辑器不会被程序写，任何 `onChange` 都是真实用户输入，直接停止增强、保留用户内容并丢弃这次增强的快照。
- `progress` 事件进入可展开的时间线（阶段 / 跳数 / 工具名 / 查询），不再压缩成一个会变的标签；完成后的证据胶囊额外展示 `groundedSymbols`、`strippedCitationCount`、`strippedExternalUrlCount`、`externalRetrievalStatus` 与 `lineageCommits`。
- TUI 同样按 ~80ms 合并草稿回填，并把 `progress` 写入状态行（此前被丢弃）。

## 上下文注入与检索预算（M5/M6）

- **初始消息只发清单**：agentic 路径的种子消息只给 `path:start-end` + 符号 + 一行理由，函数体交给 `read_symbol_slice` 按需拉取；RepoMap 正文交给 `get_repo_map`。Fast 路径没有工具，仍内联有界 snippet；既有 token/字符上限作为兜底保留。
- **工具调用收敛**：`normalizeEnhanceToolCalls` 丢弃缺必备参数的调用、去重"同工具同参数"、每跳限流；CLI runner 与 host runner 行为对齐（`focus_files` 透传、`trace_references` 输出保留 caller、`read_symbol_slice` 二进制守卫、`search_git_lineage` 尊重 `limit`）。
- **引用守卫当循环控制器**：模型宣布完成时先探测一次守卫；若终稿会被剥掉引用，就把这些精确路径交回模型多花一跳核实，最终守卫仍然执行。正常路径下 `strippedCitationCount` 应为 0。

## 引用证据守卫（确定性执行）

- 最终文本在 `done` 前经过共享的 `guardEnhanceCitations`：只保留已验证的 `@path:start-end`；文件已验证但区间未记录时降级为 `@path`；未出现过的路径去掉 `@` 与行号，保留正文。
- 证据来自初始锚点、`search_symbols`、`trace_references`、`read_symbol_slice`、用户 selection 与 lineage；fenced code block 原样保留。
- 未验证的外部 URL 会被移除（markdown 链接保留 label）。当前 Host 和 CLI 终稿均写入 `metadata.strippedCitationCount` / `strippedExternalUrlCount` 的真实计数，包括 `0`。字段可选是为兼容旧端；缺失代表未知，不是零次剥离的证据。
- 生成端明确报告输出上限截断，或真流式请求在结束事件前中断时，不得把已显示的预览当作 `done.text`，增强失败保留原稿。旧端正常返回完整非流式正文的兼容路径不变。
- `done.text` 仍是权威结果；桌面 `usePromptEnhance` 与 CLI `enhance-command` 都会用它纠正流式中间态。

## 显式外部证据通道（默认关闭）

- `PromptEnhanceRequest.externalSources` 只接受调用方显式提供的 `{ url, title?, retrievedAt, excerpt? }`；增强器不抓取 URL，不自动调用 anysearch / WebSearch / MCP。
- 外部资料只注入 user message 的独立“不可信数据”块，每请求随机 nonce 包裹；system 段只提到类别，不含外部正文。
- 单次最多 5 条、单条摘录最多 2,000 字符；最终文本中的 nonce/marker 会被清除。
- metadata 增加 `usedExternalSources` 与 `externalSources`（只列实际用 URL 或 `[n]` 引用到的来源）。
- 默认关闭：不传 `externalSources` 时行为与 Phase 1 完全一致。

## MCP 只读外部检索（Phase 3，默认关闭）

- `PromptEnhanceRequest.externalRetrieval` 只表达“是否检索”；server/tool 由宿主注入的 `PromptEnhanceExternalEvidenceProvider` 决定，核心不直接依赖 MCP。
- `createMcpExternalEvidenceProvider` 只允许显式选择的、`readOnlyHint=true` 的已连接工具；不自动发现 server/tool，不把工具描述或输出放进 system 段。
- 检索来源与 `externalSources` 合并后进入 Phase 2 数据块；15s 超时/取消会 abort provider signal。
- 失败状态（`unavailable` / `failed` / `timeout`）只产生 progress 并回退本地增强，不伪造外部断言；metadata 记录 `externalRetrievalStatus`。

## 全量实时现场注入

- Desktop / Web Composer 发起增强时自动汇聚：
  - 当前 `@file` 引用、已挂载文件附件与 `codeComments`（文件及选中行片段进入 `focusFiles` 与 `selection`）。两者都使用当前工作区相对路径；工作区外的绝对路径和越过根目录的相对路径不作为本仓库的引用证据。POSIX 路径保留大小写，不按控制端系统折叠；
  - 当前会话最近 6 条有效对话摘录（`recentMessages`）；
  - 实时 Git 分支、变更文件概览（`gitSummary`）与有界真实 `git diff` hunk（`uncommittedDiff` 优先于静态检索锚点）；
  - 活动诊断（`diagnostics`，若当前视图可用）。

## Desktop / Web 与 Settings

- 输入框操作栏入口 + `Ctrl+P`（macOS `Cmd+P`）；`Esc` / 停止按钮取消并恢复原稿。
- 流式完成后保留增强后文本在输入框内供编辑（不自动发送），展示简明「引用来源与统计徽章 + 原稿/增强对比或还原」确认条，配合有界快照栈（最多 10 次，`Ctrl+Alt+Z` / 还原按钮）随时回退。
- 模型设置页保留 `AppSettings.promptEnhancerModelSelection`（全局增强模型选择），并新增可选工作区语义向量（Context Embedding）配置卡片：非敏感配置（开关、`ollama` / `openai-compatible`、Base URL、Model、维度）存 `AppSettings.contextEmbedding`，外部 API Key 通过 `ICredentialService` 加密保存，不落盘明文，并支持一键测试连通性。
