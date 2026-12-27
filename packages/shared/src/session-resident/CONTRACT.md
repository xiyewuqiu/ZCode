# session-resident 消息合同

公开入口 `@zcode/shared/session-resident`，仅供 Desktop Main 与 Host 使用，不从 shared 根导出，不在 Renderer RPC 上发布。验收见 [共享线协议](../../../../docs/specs/shared-wire-validation.md)。

- `isSessionResidentMessageType` 只做分流，不是类型证明。`sessionResidentMessageSchema` 校验封闭消息集；私有 `residentExecutionControlSchema` 的 route 必须通过同一消息校验，原物理进程和 routeId 由 Main 复核。
- `acquire` 的空选项不打开能力。`writeOnly` 不能同时订阅，`childOf` 只能指向另一会话及其原写代。旧 owner 信封缺写代只表示可读，不证明仍有写权。Main 的 SessionResidentHub 是本机归属的唯一所有者。
- 只读订阅使用可信端口的投递模式和协商能力。帧只校验 v4 candidate，逻辑载荷由原 assembler 在归属过滤后校验。原 lease 的两端共用 resync 水位和 ACK；换代不得借旧 ID 恢复。
- `read` 与 `owner-read` 共用白名单和参数。`residentReadMatchesTarget` 在 Hub 和 owner 做语义复核，避免把目标错误当未知消息丢弃；无 lease 仅允许生命周期探测。路由到本机不带结果；`owner-read-result` 成功及 `read-result` 远端成功必须带结果。直接解码与私有 `execution/route` 均接受 `result: null`，拒绝缺字段或 `result: undefined`。
