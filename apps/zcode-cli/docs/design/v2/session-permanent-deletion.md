# 会话永久删除：准入后的读取屏障（R33）

补充 [归档会话永久删除](./session-persistence.md#归档会话永久删除) 与 [删除屏障](./session-event-store-retention.md#删除屏障与-journal-投影一致性f36)。CLI SQLite 的 `session_purge` 是唯一删除事实，按记录自身的 `session_id` 判断，不依赖父会话是否可见，也不等待文件或正文清理成功。

```text
beginSessionDeletion 写事务提交 → 根和附属会话各自有 deleting 凭据 → 普通读取不可见
                                      └─ 中断后按原凭据续删 → completeSessionDeletion 提交 deleted
```

- `recallPreviousInputHistory` 在项目内排序和 `skip` 分页之前排除有凭据的输入。保留未绑定会话的输入和仍可见的独立 fork；连续去重以最新可见输入为准。
- `queryAppUsage` 的模型、轮次和工具查询共用同一 SQLite 只读快照，先排除有凭据的行再做总量、平均值、最长会话、排行、逐日及每日模型分组。`queryTaskUsage` 在计算增量和来源基线前过滤，命中凭据时返回请求的会话 ID、零计数及空基线。
- 单项、批量预检和写锁复检只把仍可见的独立 fork 列为保留分叉。fork 自行准入后，父预检不再列出它，旧 revision 失效；不能据此过滤续删所需的凭据、保留附件、引用扫描、运行预留或待清理行。

验收（`session-store-permanent-deletion.test.ts`）：在 `begin` 已提交、`complete` 尚未执行时，混排根、附属会话、独立 fork 和无会话的项目输入，核对逐页结果与去重；核对整份应用统计只剩可见用量、根和附属会话的任务统计为空。另一连接在聚合中途准入时，本次结果仍属原快照，下次读取排除整树。独立 fork 先准入时，单项与批量父预检一致，旧计划被拒，fork 仍能按自身凭据续删。
