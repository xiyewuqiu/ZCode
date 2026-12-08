# Prompt Enhancer

上下文感知的提示词增强：在发送前把草稿重构为结构化执行规格，不自动发送。

## 服务契约

- `prompt.enhance` 由 `IPromptEnhancerService` 提供：
  - `enhance(request)`：开始一次增强；通过 `onDidEnhanceEvent` 推送 `started` / `delta` / `done` / `error`。
  - `cancel(requestId)`：中止底层模型请求。
- `PromptEnhanceRequest` 至少包含 `requestId`、`workspacePath`、`draft`，可选 `focusFiles`、`selection`、`recentMessages`、`gitSummary`、`enhancerModel`、`locale`。
- 增强模型由 `AppSettings.promptEnhancerModelSelection` 指定；`null/undefined` 表示跟随当前对话模型。
- 锚点来自 Context Engine 的真实检索结果；系统指令禁止虚构锚点之外的文件路径或函数名。

## 输出结构

增强后的提示词固定包含：

1. 核心目标
2. 锚定文件与符号
3. 既有架构约束
4. 关键边界条件

## Desktop / Web

- 输入框操作栏按钮 + `Ctrl+P`（macOS `Cmd+P`）。
- 生成中原地流式写入输入框；`Esc` 或停止按钮取消并恢复原稿。
- 完成后停留在输入框，供继续编辑；不自动发送。
- 有界快照栈（最多 10 次），`Ctrl+Alt+Z`（macOS `Cmd+Alt+Z`）或 `↩ 还原原稿` 胶囊逐级回退。
- 状态栏显示 Context Engine 索引胶囊，点击可触发增量刷新；轮询不高于每 5 秒一次。

## CLI / TUI

- TUI 输入框 `Ctrl+P` 与 `/enhance` 复用同一管线；`Esc` 取消并恢复。
- `zcode --enhance "<prompt>"` 非交互式输出增强结果，错误时非零退出。
- CLI / TUI 启动时挂载 workspace 级 Context Engine；不阻塞启动，首次查询才索引。
