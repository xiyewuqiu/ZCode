# 会话组织态与自动化

## 公开入口与依赖方向

- `index.ts` 是浏览器安全的 session 契约入口：只导出 `IZCodeTaskService`、任务类型、`SessionRealtimePort`、纯 cron 校验与 `buildPerTurnChangeSummaries`（只依赖 `@zcode/shared` 的纯 diff 计算，不访问存储、不承载调度）；它不装载仓库、SQLite schema 或调度器。跨包契约通过 `@zcode/services/session`，Node/Host 实现仍通过 `@zcode/services/node` 装配。
- `automationService.ts` 是包内 Host 的 Node-only 调度实现，仍由 `@zcode/services/node` 装配；它不进入 `index.ts`，不改变纯投影 helper 的无存储/调度依赖边界。
- Node/Host 只能从 `@zcode/services/node` 装配 `TaskIndexRepo`、`AutomationRepo` 和 `AutomationService`；这些实现不反向导入 `index.ts`，避免入口循环。
- `automation/index.ts` 是自动化存储子域的公开入口，仅供 `TaskIndexRepo` 与自动化仓库在同一数据库连接上调用；它不是新的 RPC、队列或调度 owner。

- Host 内 `taskIndexRepo.ts`、`automationRepo.ts` 是存储入口。跨包通过 `@zcode/services/node` 已公开的能力装配。`automation/index.ts` 只供仓库在原连接上执行同步存储操作，不是新的 RPC 或调度入口。
- `sessions.sqlite` 中的会话、标题、时间、正文、删除和执行事实归 CLI。Host 的 `tasks.sqlite` 只承载组织态、CLI 事实镜像和自动化定义、运行台账。schema 由 `tasksDatabase/schema.ts` 准备，仓库不建第二套基线。

```text
CLI 事实 / 用户组织操作 → TaskIndexRepo 原有按工作区和任务串行的写链
  → 归属、分组及任务行写入 → 首次归档在同一事务暂停绑定任务 → 提交或一起回滚
AutomationService 计算计划 / scheduler 申请认领 → AutomationRepo → 同库定义与运行台账
  → Host 核对本轮并向 CLI CommandInbox 提交 → 原尝试回执或真实终态 → 原台账结算
```

工作区键为 `workspaceIdentity?.trim() || workspacePath`；文件操作仍使用真实路径，远端连接另核对 `remoteSessionId`。归档暂停只匹配本工作区的 `targetTaskId`，不撤回在途执行。重复归档不再次暂停用户已重新启用的任务。

验收：同路径不同身份互不影响；旧未读水位不能清新未读；删除先于首帧到达时，迟到展示更新不能复活任务；永久清理屏障继续阻止重建。认领、交错回执和失联验收见 [自动化存储](automation/CONTRACT.md)；数据库所有权见 [独立基线](../../../../docs/desktop/local-database-baseline.md)。
