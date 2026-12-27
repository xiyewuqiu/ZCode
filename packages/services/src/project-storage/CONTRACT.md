# Project storage

Host 持有项目、roots、任务组织态、分组与创建回执；CLI 持有会话事实和正文。
结构由 [独立构建数据库基线](../../../../docs/desktop/local-database-baseline.md) 定义，启动通过共用 SQLite storage 入口直接初始化完整 v1 schema。

- 不从旧 settings/workspace/group 导入项目，不扫描旧任务补齐身份，不建立迁移账本。
- 新任务身份及首次归属与 INSERT 共用事务。ownership_decided 只记录当前归属是否已确定，合法 NULL 不被再次自动分配。
- fork 从可信同 Host/workspace 的父行继承项目和 worktree 执行目录，不能按目录猜测父归属。
- 项目移动只修改组织态，不改变 CLI cwd、配置、时间、正文或运行 owner/lease。
- CLI 标题、存在性和活动时间只由事实同步写入；不向 CLI 回灌历史 Host 标题。
- pending_delete 保存当前已接受但未确认的归档删除命令；CLI 确认后清零。它与项目归属分离，不复用旧 handoff 位图。
- 创建命令按 workspace/client/command 分配幂等回执；重试不能新建第二个会话或覆盖首次目录。
- 项目保存、移动、排序、恢复与清理在现有写事务中执行，名称、roots、Host 范围与外键约束保留。
- 远端直接使用 server ID + workspacePath 身份，不合并旧 identity，不保存旧迁移报告或备份。
- 手机与桌面复用同一持库 Host；continuous/replayable、owner/lease 和 workspace identity 隔离保持各自原有语义。

## 项目清理与创建预留

按[项目管理「彻底删除数据」](../../../../docs/superpowers/specs/2026-10-24-project-management.md#彻底删除数据)，普通 `deleteProject` 只软删项目，可恢复；移除远程入口、任务软删除、快照缺席和撤销预留均不产生永久删除凭据。

```text
已移除的本机项目 → readProjectTaskRefs 固定原项目和任务引用 → CLI purgeSessions
  kept / failed → 不改任务
  deleted → 目录失败 → markTasksDeleted 保留删除镜像、cwd 和项目供重试
          → 目录成功 → purgeTasks 同一写事务：复核原归属 → task_purge.deleted → 清任务与分组行
```

两种回写只处理原清单中 CLI 明确确认的任务，按本机 Host、仍软删的原项目、`resolveWorkspaceKey` 和 taskId 复核，不按目录、项目或父子关系扩删。永久凭据复用 TaskIndex 的 `(workspace_key, task_id)` 终态和现有插入保护；不另建删除队列，不合成 CLI 时间。`releaseReservedTask` 只撤销本 Host 尚无事实、无删除命令或凭据的临时预留及其同键创建回执。

验收场景（同库两窗口交错操作）：

1. 仅移除后恢复，原任务可见且无新增永久凭据。显式删除时保留运行中、被引用和失败项；目录失败后仍可读原 cwd，重试成功才清行。
2. 成功清行后重放旧摘要、removed、创建或 fork ACK，索引和分组不重建；重复清理幂等，已有 pending 永久凭据推进到 deleted，事务失败则凭据和清行一起回滚。
3. CLI 等待期间任务移走、原项目恢复或任务行消失，旧清单不得清理新归属或凭空写屏障。其他 Host、同路径不同 identity、同工作区换 ID 的后继及其分组和回执不变。
4. 先收到 removed 再放弃创建，即使 `cli_created_at` 为空也保留墓碑和回执；待确认删除、已有 CLI 事实或永久删除凭据同样不能当预留撤销。普通空预留首次释放返回 released，重放返回 absent，不写永久凭据。
