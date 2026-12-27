# cli-session-data

Host 负责选择持有运行态的 CLI；CLI 通过存储端口、文件端口和本进程的驻留事实处理 `v4/storage/sessionData/*`。两条删除路径都以根和自有后代为单位，不把独立 fork 当作后代。

## 项目数据清理

[项目管理](../../../../../../../docs/superpowers/specs/2026-10-24-project-management.md)和[会话持久化](../../../../../docs/design/v2/session-persistence.md)规定了 `measure` / `purge` 的范围。`SessionDataHost` 不管理 Host 的任务索引或项目目录。

- `measure` 按根累计会话文件大小，另按目录测量记忆。缺少存储行的根仍按自身 ID 处理，以便清理残留文件。
- `purge` 先整树保留忙碌会话（`running`），再保留附件被删除范围外会话引用的树（`referenced`）。每保留一棵就将其移出可删集合，直到没有新增保留项。
- 可删除的树先释放空闲运行态，不发布 `session.removed`；再逐个删文件、删存储行，最后从本进程的列表投影移除。文件失败时保留行供重试，已删文件不会回滚。各根与各目录分别记录结果。

## 归档会话永久删除

[归档管理](../../../../../../../docs/superpowers/specs/2026-09-11-archive-management.md)使用 `SessionDeletionHost`，共享附件只保留对应文件，不因此保留整棵会话树。

```text
deletionPreview / deletionPreviewBatch → 校验归属、运行态与引用 → 预览 revision
deletionExecute → 复检 → 存储写屏障（operationId）→ 释放运行态 → 清文件 → 完成删除 → 移除索引
```

- 批量预检按输入顺序逐项返回预览或错误。先取自有树，发现产物后再对相应根批量查引用。预览修订号包含存储修订号、文件相对路径和大小及阻断原因，不是文件内容摘要。
- 执行携带原工作区、`revision`、`operationId`。首次准入前比较预览修订号、复核忙闲；存储层使用其自身修订号建立写屏障。已经完成的删除返回 `deleted`，已准入的重试按删除凭据继续，不用清理前的文件清单重新判定变更。
- 未准入时的明确阻断返回 `blocked`，已准入但未完成的清理返回 `incomplete`。已有删除凭据时身份不符会抛错，不能当作未准入释放 Host 预留；回包丢失也不能推断未执行。
