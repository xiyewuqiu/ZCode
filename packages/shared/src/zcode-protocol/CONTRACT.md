# zcode-protocol 共享入口

`@zcode/shared` 通过此处保留旧协议、能力探测与稳定 External API 的既有导出；根入口只通过本 barrel 暴露这组旧协议，不为同一 schema 再维护 leaf re-export。不要增设跨包深导入。v4 走 `@zcode/shared/zcode-protocol-v4`，本机只读挂接走 `@zcode/shared/session-resident`。验收见 [共享线协议](../../../../docs/specs/shared-wire-validation.md)。

- 旧主协议版本与 v4 物理帧版本相互独立。共同的显示载荷、版本常量直接复用叶子定义；只有线形状相同才允许别名，不能反向导入依赖旧入口的 v4 命令模块。
- `external-api.ts` 是六组核心能力、版本交集、请求与响应 schema 的定义处。未知声明可协商，不自动授权；可选扩展与实际端口裁剪由 server 负责。业务 ID 原样往返，文本与 workspace 身份按各自规则校验；请求 id 不是命令幂等键。
- External API 的原生命令回执仍走 `@zcode/shared/zcode-protocol-v4` 的 `commandAckSchema`。可选且严格的 `externalBinding` 仅关联原 clientId、sessionId 桶、type 和适用的交互号或执行号；不携带回答、子绑定或租约，不新增对外字段。旧 ACK 可解析，外部成功确认要求绑定，见[控制面 §5.3](../../../../docs/specs/external-api-control-plane.md)。
- `session/bindChild` 是 CLI 向发起服务的反向确认，不是用户写命令。`residentChildBindingId` 仅作当次关联；Host、服务和原 Worker 校验归属后才能执行。`session/releaseIdle` 只认可目标实例的明确回执，`workspace/checkIdle` 不生成或转移租约。
- 传输解析、命令准入、权限和异步结果归属分层处理。这里不持有连接或会话状态，不实现兜底重发。类型由 schema 推导；消费者仍可从原路径使用 `shape` 及 Zod 对象组合方法。

## 共享入口回归场景（待运行）

- 从根入口加载 `hostIncomingMessageSchema` 和 `hostResponseMessageSchema`，并从同一入口导入 `HostPreparedProjectWorkspace`、`ProjectWorkspaceNavigationRequest` 类型。校验 owner 七种请求及各自增加 `requesterHostId` 的投递：本地路径可回落，错误 `workspaceKey` 均拒绝；远端 Hook 缺身份两端均拒绝。入队与成功回执中的 `taskCommand` 也按自身路径和身份验键，其 `traceId` 不等于当前 owner 的 `runId` 不是错误。
- 快照失效、列表失效、镜像批次各走发布与投递；前两种不要求顶层 `runId`，批次与租约目标、申请都拒绝 `runId !== traceId`。对单独的失效事件也校验身份回落，不能只在投递时拒绝错误工作区。
- Source 首连允许复用第 2 代或更高代。换代 A→B、代次 2 通过单帧检查；A→A、代次 1、请求或回执的关联键带首尾空白或 NUL 均拒绝。未绑定描述符可省工作区，绑定与远端端口不可省；真实前代与物理进程由 Main 和 Registry 校验。远端 Provisioning 也按原 `sourceServerId`、`remoteSessionId` 和 `requestId` 关联；`environmentKey` 是独立复合键，保留 WSL 等已有分隔符。
- External API 的 `workspacePath` 必须是原路径，`workspaceIdentity` 可规范化但不得含 NUL；缺身份的本地目标合法，路径不因身份存在而被改写。
