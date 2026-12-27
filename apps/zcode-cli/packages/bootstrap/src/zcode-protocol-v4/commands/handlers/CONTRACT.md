# V4 原生 handler 合同

`handlers/` 只包含已经通过 `CommandInbox` admission 的命令处理器。`index.ts` 的 `NATIVE_HANDLERS` 是唯一注册表，executor 通过命令类型一次选择一个 handler；handler 不接收 wire 外的第二个 queue，也不直接写 ACK/LRU。

- handler 可以调用 `V4CommandCoreHost` 的 Core admission、持久事实和投影等待端口，但不能用 Bootstrap controller 猜测 Core busy/idle。
- `input-admission.ts`、`prompt-turn.ts` 和 `record-access.ts` 提供共享原语；具体分组文件只负责自身命令集合。
- handler 抛出的结构化错误由父级 executor/gateway 统一收口；已接纳输入的 completion 仍由 Core receipt 负责，不能以 handler 返回值伪造整轮完成。
- 新 handler 只在 `index.ts` 注册，命名与分组保持 `session-flow`、`queue`、`session-mgmt`、`selection-side-session`、`goal-compact`、`model-config`、`interaction-background`、`fork-edit-retry`、`file-rewind`、`assistant-feedback`、`highspeed-metrics` 的现有边界。
