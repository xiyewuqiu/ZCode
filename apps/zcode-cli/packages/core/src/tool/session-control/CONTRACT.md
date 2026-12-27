# 会话控制工具边界

可信启动装配注入 `SessionControlBinding`。CLI 与 App 分别使用核心包的 facade、输入 schema 和结果 schema。工具只做校验、调用与结果映射，不访问存储、网络或 runtime 实现。

```text
启动绑定 → 根 runtime → registry / executor → 工具 → 核心 facade → 生产端口
```

工具名不带运行位置前缀：独立 CLI 注册共有 8 个（ListSessions、ReadSession、CreateSession、ForkSession、SendToSession、WaitSessions、InterruptSession、RenameSession），App 另注册 ListProjects、OpenSession、SetSessionArchived、SetSessionPinned。同名工具按可信绑定选择 CLI 或 App 变体（`sessionControlToolsByKind`），首次装配与分支刷新使用同一个 runtime 记录的运行位置，不回落到另一种。权限规则名为 `session_control.<method>`。模型用 `sessionId` 指向已有会话，完整引用留在端口和结果中。模型不能选择来源、调用者或授权范围。handler 再次核对根 session 与 runtimeScope；子代理不注入控制权。

全部工具 deferred 并有 searchHint。读取和 wait 为 readOnly / none；其余为 system 且 needsApproval，由现有 executor 权限流程裁决。结果预算 32 KiB，超限走 artifact。取消 wait 不停止目标；可能已接纳的写请求必须使用原 requestId 对账。

## App 写工具回执与对账

```text
SendToSession → executor → App binding → appControl/sendToSession → 目标 owner
模型可见结果 ← executor ← App binding ← 接纳回执或明确拒绝
```

- 首次写入由工具注入 `requestId = toolCallId`。ACK 丢失或无法校验时，模型看到结果未知、原 `requestId` 和 `retryOf` 指引，不暴露传输异常，也不自动重发。仅在重试同一请求时传 `retryOf`：反向 RPC 用本次 `callId`，`input.requestId` 仍是原号，不转发 `retryOf`。
- Host 明确拒绝（`ok: false`）保留拒绝原因，不提示结果未知或重试。派发后取消只对本次 `callId` 发 `appControl/cancel`，不打断目标；模型仍需按原号对账，不能据此认定未接纳。
- `admission: accepted`、`delivery: start_now | queued` 只证明接纳。模型拿到原号和 `operation`，不能把工具调用成功当作目标执行完成；按 `sessionId` 和 `commandId` 调用 `WaitSessions` 查询。

回归入口：`packages/core/tests/session-control/tools.test.ts` 验证工具面，`executor.test.ts` 验证执行器；`packages/bootstrap/tests/session-control/app-client.test.ts` 只替换反向 RPC 的 `requestClient`，串联真实 App 工具、执行器、绑定与模型可见结果。同目录 contract.test.ts 验证有限集合。
