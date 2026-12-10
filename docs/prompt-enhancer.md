# Prompt Enhancer

上下文感知的自适应多跳代理式提示词增强服务（V2）：在发送前将草稿重构为可直接执行的高质量指令，保持可编辑与用户主导，绝不自动发送。

## 服务契约

- `IPromptEnhancerService`：
  - `enhance(request)`：发起一次增强，经 `onDidEnhanceEvent` 按序推送 `started` -> zero or more `progress`（阶段/跳数/工具检索进度）-> `delta`（真流式增量文本）-> `done`（含权威正文与检索引用摘要 `metadata`）或 `error`。
  - `cancel(requestId)`：主动取消并中止底层的工具循环与模型流请求，发出 `{ type: "error", message: "cancelled" }`。
- `PromptEnhanceRequest` 包含 `requestId`、`workspacePath`、`draft`、可选 `mode`（`"auto" | "fast" | "deep"`）、`focusFiles`、`selection`、`recentMessages`、`gitSummary`、`enhancerModel`、`locale`、`diagnostics`、`uncommittedDiff`。
- 统一服务实现：`apps/zcode-cli`（TUI `Ctrl+P` / `/enhance`、`zcode --enhance`）与 Host 共用共享核心编排器，不再维护漂移的独立增强提示词副本。

## 自适应双档 Agentic 检索与真流式输出

- **Fast-Path**：针对短且指向明确的局部草稿，直接结合本地混合检索（FTS5 + Trigram + 向量 + Call Graph）、`getRepoSymbolMap` 与最近历史变更摘要一次完成高质量改写（低延迟首包）。
- **Agentic Multi-Hop**：针对复杂、跨模块或概念模糊的需求，在增强阶段赋予只读检索工具集（`search_symbols`、`trace_references`、`read_symbol_slice`、`get_repo_map`、`search_git_lineage`），允许最多 4 轮自主下钻核实真实路径、函数签名、调用方与历史约束，随后进入最终撰写阶段。
- **真流式**：底层 `workspace/generateText` 支持真流式增量通知（`stream: true`），模型侧基于 `model.streamText` 实时下发 token 增量；不兼容旧服务端时平滑降级为单包完成，不再硬切分假切片。
- **自适应输出结构与严格事实约束**：不再对所有长草稿强制套用僵化的固定四段中文大标题，而是依据任务类型（Bug 修复、特性开发、架构重构、调查问答）输出结构清晰、可直接执行的规范/提示词；系统指令严禁虚构任何未在现场输入或工具检索结果中出现的路径、符号或行号。

## 引用证据守卫（确定性执行）

- 最终文本在 `done` 前经过共享的 `guardEnhanceCitations`：只保留已验证的 `@path:start-end`；文件已验证但区间未记录时降级为 `@path`；未出现过的路径去掉 `@` 与行号，保留正文。
- 证据来自初始锚点、`search_symbols`、`trace_references`、`read_symbol_slice`、用户 selection 与 lineage；fenced code block 原样保留。
- 未验证的外部 URL 会被移除（markdown 链接保留 label）；`metadata` 增加可选 `strippedCitationCount` / `strippedExternalUrlCount`，用于证明守卫实际执行。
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
  - 当前 `@file` 引用、已挂载文件附件与 `codeComments`（文件及选中行片段进入 `focusFiles` 与 `selection`）；
  - 当前会话最近 6 条有效对话摘录（`recentMessages`）；
  - 实时 Git 分支、变更文件概览（`gitSummary`）与有界真实 `git diff` hunk（`uncommittedDiff` 优先于静态检索锚点）；
  - 活动诊断（`diagnostics`，若当前视图可用）。

## Desktop / Web 与 Settings

- 输入框操作栏入口 + `Ctrl+P`（macOS `Cmd+P`）；`Esc` / 停止按钮取消并恢复原稿。
- 流式完成后保留增强后文本在输入框内供编辑（不自动发送），展示简明「引用来源与统计徽章 + 原稿/增强对比或还原」确认条，配合有界快照栈（最多 10 次，`Ctrl+Alt+Z` / 还原按钮）随时回退。
- 模型设置页保留 `AppSettings.promptEnhancerModelSelection`（全局增强模型选择），并新增可选工作区语义向量（Context Embedding）配置卡片：非敏感配置（开关、`ollama` / `openai-compatible`、Base URL、Model、维度）存 `AppSettings.contextEmbedding`，外部 API Key 通过 `ICredentialService` 加密保存，不落盘明文，并支持一键测试连通性。
