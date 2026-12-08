# Message Stream Display Settings

「Agent 能力 → 行为与工具」中的两个开关独立控制对话详情消息流的展示内容：

- `messageStreamShowReasoning`：开启时展示全部 reasoning / thought 行；关闭时每个 assistant 轮次仍展示第一条 reasoning，后续 reasoning 隐藏。
- `messageStreamShowTodos`：开启时展示 Todo 工具卡片，关闭时不展示。

四种开关组合都必须成立：首条 reasoning 始终展示；“显示思考过程”只控制同一轮的后续 reasoning，“显示待办”独立控制 Todo。设置变化通过共享设置快照传入 V4 `SessionPane` 的行渲染上下文；每轮首条 reasoning 的 `rowId` 由 `ConversationTurnGroup` 根据该轮全序行派生，不复制 renderer-local 可见性状态。

“显示思考过程”对新用户默认开启，磁盘中的 `true` / `false` 始终是权威用户选择；本构建不再做升级时的一次性默认值改写。

这两个开关只裁剪 UI 渲染，不修改 CLI projection、session snapshot、工具执行结果或持久化消息。`ConversationStatusPanel` 继续按 `plan` / `todoGroups` 展示会话进度摘要，不受 `messageStreamShowTodos` 影响。

桌面端 `desktop-continuous` 与手机 Web 端 `web-remote-replayable` 复用同一渲染规则；开关不参与传输、恢复、队列或 workspace identity 判定。
