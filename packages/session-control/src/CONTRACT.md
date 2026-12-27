# 会话控制核心

[会话工具设计](../../../docs/architecture/zcode-app-control-design.md)定义了两种运行位置。`@zcode/session-control/contracts` 提供类型和 schema，`/cli`、`/app` 分别导出八个和十二个动作的工厂，`/testing` 只供测试。用例不互相导入，不保存会话、命令队列或幂等账本。

## 身份和授权

```text
可信上下文 + 输入 → 校验与目标解析 → access 授权 → 目标 owner → 回执校验
                                     └→ 观察端口 → 快照 + 有序更新
```

- 公开方法接收 `(trustedContext, input)`。会话类调用方带 `rootSession`；只有 App 还接受 Host 构造的 `caller: "client"`，不带根会话。身份、授权、追踪和目标窗口不由模型提供。
- 普通已有会话操作在工具面只接收 `sessionId`，用例允许完整 `session` 或 `sessionId` 二选一。裸 ID 由查询端口解析；找不到报 `forbidden`，解析成其他 ID 报 `invalid_output`。解析不等于授权，业务端口接收完整引用。
- 会话按 `kind`、来源、`workspaceIdentity?.trim() || workspacePath` 和 `sessionId` 区分，操作再加 `commandId`。App 项目以来源和 `projectId` 标识，不用目录代替。`scope` 和 `fence` 只服务本次调用；实际归属、连接代际及命令准入由对应 owner 核验，Host 授权与 CLI 执行不是跨库事务。
- CLI 的 `readAnyLocalSession` 仅允许列表、读取跨 workspace；其余操作仍受 `allowedScopes` 约束。创建时，根目录必须恰好匹配一个授权范围，不接受调用者指定 cwd。
- App 列表使用 `discoveryScopes ?? allowedScopes`，显式空数组不回退。项目列表只使用 Host 和项目范围；会话列表可按项目收窄，默认排除归档。`searchScope.scopes` 是实际搜索成功的授权子范围，列表行必须落在其中。`unavailableSources` 只作诊断，空结果不代表所有来源都无匹配。发现权限不授予正文、执行、组织或导航权限。

## 写入与回执

- 工具层用 `retryOf ?? toolCallId` 注入写入的 `requestId`。仅同一意图可复用该身份。结果不明不代表未执行，核心不自动重试。App 端口的创建 `mode` 和发送 `model` 仅供可信客户端，不能通过模型工具传入。
- 创建分别报告 `creation`、`firstInput` 和 `delivery`；发送分别报告 `admission` 和 `delivery`。接纳不等于执行完成。分叉必须返回不同的新会话才能报告创建成功。中断针对已观察到的执行 ID。
- 读取与写入不隐式导航，归档不中断执行。只有 `openSession` 请求 UI 导航；没有导航端口时返回 `unavailable`。

## 等待与释放

- `waitSessions` 可回放创建或发送回执中的 `operation`。工具解析只保留 `sessionId`、`commandId`；用例对每个操作要求 `session`、`sessionId` 至少有一个，同时提供时 ID 必须相同。解析后拒绝重复操作和会话类自等待。`any` 和 `all` 都先授权全部目标，再打开观察流。
- `initial` 与 `updates` 之间不能丢事件。适配器去重并按同一 epoch、严格递增 revision 交付；断连、缺口或换代须显式失效。观察失效或提前结束返回 `unknown`，授权或打开观察流失败则抛错。
- `completed`、`interrupted`、`failed`、`needs_attention` 都满足单项等待。外层 `completed` 仅表示满足 `any` 或 `all`，不表示目标全部成功。已满足项停止观察并保留快照，`needs_attention` 不代表执行终止。
- 默认等待 30 秒，上限 300 秒。`timeoutMs=0` 仍给授权与打开观察流 30 秒预算，只读各项初始快照，`any` 也须收齐再判定。超时或等待中取消返回 `timed_out` 或 `cancelled` 及已知快照，不停止目标。
- 无论结束原因，都须释放 deadline 和已打开或迟到的 feed。`close()` 必须幂等并唤醒待取更新；清理失败不得阻止其他 feed 释放。
