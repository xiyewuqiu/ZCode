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
