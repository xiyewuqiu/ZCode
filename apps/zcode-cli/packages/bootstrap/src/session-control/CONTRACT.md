# App 会话控制反向客户端

`createAppSessionControlBinding` 将 `AppSessionControl` 的十二个动作绑定到一个根会话。构造时不发请求、不创建 runtime。协议装配仅在启动偏好明确启用 `appControlEnabled` 时注入：允许无父会话的 `interactive`、`workflow_parent`，以及独立的 `fork`；fork 的历史来源不表示继承调用方权限。

```text
根工具 → 校验绑定和参数 → requestClient → Host 按实际连接重建授权 → 目标 owner
工具取消 → appControl/cancel（callerSessionId + callId）→ 尝试释放本次调用
```

- `context()` 返回根身份，执行时还须提供 `toolCallId`。客户端类调用、根 ID、路径、workspace identity 或来源不匹配均在发送前拒绝。`callerSessionId` 取绑定值，`callId` 标识本次工具调用，`turnId` 和 trace 按需传递。授权范围不由 CLI 代 Host 决定。
- `appControlProtocol` 校验请求和响应。Host 明确拒绝时保留其错误码和消息。请求或回包校验失败、信号尚未取消且已提交参数带 `requestId` 时，报 `unavailable` 并带回原 `requestId`；只能用它作为同一意图的 `retryOf`，不能换成本次 `callId`。其他异常向上传递，不切换到独立 CLI。
- 反向 RPC 的超时预算为普通调用 60 秒、`waitSessions` 310 秒，区别于业务等待期限。发送前已取消则不发请求；在途取消尽力通知 Host，不中断目标执行。超时或取消都不能证明写操作未接纳，客户端不自动重发。

[会话工具设计](../../../../../../docs/architecture/zcode-app-control-design.md)规定了授权、幂等和观察边界。读取不导航、不标已读；桌面 continuous 与手机 replayable 仍由原 Host 交付。
