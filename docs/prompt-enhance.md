# Prompt Enhance Architecture Alignment

桌面端（Host `PromptEnhancerService`）与 CLI/TUI（`zcode --enhance`、TUI `/enhance` / `Ctrl+P`）共同遵循 `docs/prompt-enhancer.md` 契约，模型调用统一走 ZCode Agent Runtime 的 `generateWorkspaceText`（支持 `messages`、`tools` 与真实 token 流通知）。

- 所有增强通道共享同一套自适应 Fast-Path / Multi-Hop Agentic 编排与防幻觉提示词策略；
- 最终文本在 `done` 前经过共享的引用证据守卫（`guardEnhanceCitations`）：未验证的路径/行号会被降级或移除，未验证的外部链接会被移除；`done.text` 仍是权威结果；
- 外部资料只通过 `PromptEnhanceRequest.externalSources` 显式传入，增强器不自动联网；外部正文以随机 nonce 包裹的数据块注入 user message，metadata 通过 `usedExternalSources` / `externalSources` 证明实际来源。
- 可选 MCP 只读检索通过 `externalRetrieval` + 注入的 `PromptEnhanceExternalEvidenceProvider` 接入；默认关闭，失败/超时明确回退本地，不自动发现 server/tool。
- 不单独区分第三方独立直连 HTTP 分支，直接复用当前用户所选模型或 `AppSettings.promptEnhancerModelSelection` 解析后的完整能力；
- 工作区上下文索引优先读写 Host 与 CLI 统一路径下的 `context-v2.sqlite`，保证增强阶段与真正发送执行阶段看到一致的代码与变更事实。
