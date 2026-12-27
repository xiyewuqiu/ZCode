# task-facts

会话事实摄入和命令交接的唯一应用入口。无 SQLite、Agent 进程、计时器、UI 或第二份状态缓存；存储、CLI 来源和事件发布通过端口注入。

- CLI 拥有 title/source、created/updated、lastOutcome 与 deleted；Host 只投影这些事实。
- `ingest` 接收已通过协议 schema 校验的 sessions-index 摘要，不使用 Host 时钟。摘要与 reconcile 均传递持久 `parentSessionId` 为 `forkedFromTaskId`，让存储层首次接纳使用同一父身份；本模块不推断项目。
- `mutate` 先执行 CLI 原生命令，再 reconcile 确认；失败直接抛出，不乐观写 SQLite。
- `reconcile` 每批最多 256，查询快照缺席的未确认行及 `pending_delete` 行。缺席或 `exists:false` 不推断删除，也不清除待确认命令。只有同一 workspaceKey + taskId 的 CLI `session.removed` 或 `exists:true, deleted:true` 才确认软删除。
- 每次 await 后核对订阅代际/水位；跨窗口以共享库写事务中的删除标记为准。组织态由 project 服务拥有，此模块不修改 pin/archive/read/project。
- 桌面 continuous / 手机 replayable 共用 CLI owner；协议传输、READY、CommandInbox 的 FIFO 与去重保留在原有协议层。
- `pending_delete` 只记录已接受的归档删除，确认时与删除镜像同事务清零。软删除不冒充 `task_purge` 永久删除；永久删除后不重建索引。

多窗口验收（同一 workspaceKey + taskId）：

```text
A 获取首帧，尚未写入 → B 收到 CLI removed → 写入不可见的删除标记 → A 迟到摘要或正文不能恢复任务
A 发起 child 身份查询 → B 接受归档删除 → A 迟到清理保留待确认行 → CLI 确认后保留删除标记
```

没有摘要时，删除标记不填 CLI 标题、创建或活动时间；重复确认幂等，按 provider 查询删除集合仍能命中。其他 workspace 的同名任务不受影响。

冷恢复 child 索引修复通过最小 listSessions/listTaskMetas/removeSubagentIndexRow 端口执行，每批 64 条、existing-only，逐条核对工作区身份和订阅代际；只删被 CLI 明确标为 subagent_child、workflow_child、nested_workflow_child、selection_side_chat 的隐藏索引，不删正文。fork、workflow_parent、未知类型及身份未确认的记录保留；列表隐藏不改变辅助对话的聊天能力。
