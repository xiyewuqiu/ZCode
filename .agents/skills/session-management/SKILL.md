---
name: session-management
description: 修改独立版 ZCode 会话、项目、分组、任务组织态、数据库基线或 workspace 身份前读取。
---

# Session 管理

当前数据库规则以 [独立构建数据库基线](../../../docs/desktop/local-database-baseline.md) 为准。
本独立版没有上游 migration、旧库接管、旧字段回填或降级兼容；不得恢复这些已退役路径。

## 所有者

- CLI sessions.sqlite：会话存在性、标题、正文、创建/活动时间、结果、目标和分叉事实。
- Host tasks.sqlite：项目、roots、分组、置顶、归档、未读、创建回执、组织顺序和 CLI 事实镜像。
- cli_* 只由事实同步写入；Host 不按时钟、快照或旧标题生成 CLI 事实，CLI 不写 Host 组织库。

## 不变量

1. workspace key 使用 workspaceIdentity?.trim() || workspacePath；文件操作和 cwd 使用真实路径。
2. 会话 cwd 创建后不因项目移动而改变；项目附加目录不改变配置发现链。
3. 新任务身份和首次归属与 INSERT 同事务提交；ownership_decided 记录已确定的合法 NULL，重启不重新归位。
4. fork 继承可信同 Host/workspace 的父行及其 worktree 执行目录，不按目录猜测。
5. CLI 是标题、时间和删除事实的唯一写者；手动 custom 标题不能被默认标题覆盖。
6. Host pending_delete 只保存当前已接受的归档删除命令；CLI 确认后清理，不承接历史标题交接。
7. 未读使用 expectedUnreadAt CAS，pin/archive/rename 不改 CLI 活动时间。
8. projects/roots、创建回执、永久删除保护与唯一约束直接属于初始 schema。
9. 本地合法未归类任务可见；远端固定单 root 项目及跨 Host 隔离保留。
10. desktop-continuous 与 web-remote-replayable 复用同一 owner/sequence，缺席快照不代表删除。
11. schema 只通过 sqliteStorage.prepare 创建；未知基线或结构明确拒绝，不补列、不删库、不删 WAL。
12. 锁等待有界且响应取消。未来升级先写 spec，再设计独立版自己的迁移；不复制上游历史链。

## 修改顺序

先确认事实与组织态所有者、命令准入及幂等边界，再同步当前 schema、类型、读写方、规格和验收场景。
App 业务单测已退役，使用 E2E 或可重复运行时场景；CLI/工程保留定向回归。用户明确禁止测试或构建时不执行，报告未验证范围。
