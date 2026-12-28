# 共享线协议校验与兼容边界

> 状态：单帧校验已接入（Wave 3.7，2026-12-28）。下列是验收条件，不是测试结果。恢复判定见[执行恢复](./session-execution-recovery.md)，只读租约与接管见[会话驻留](./session-resident-attach.md)和[跨窗口接管](./cross-window-takeover.md)，写权见 [Source 写归属](./source-session-write-ownership.md)。

## CLI 内部恢复事件验收

从 `@zcode/contracts` 仅类型导入 `RecoveryCheckpointProjection`。`session_resumed` 无 `recovery` 的历史事件仍可用；有恢复投影时区分未读、缺失、无效、过期与已验证的 checkpoint，并记录状态来源、执行结论、候选步骤和待确认项。验证成功才有日志水位和消息锚；仅有 turn 与调用号的未知效果仍须确认，不补造 message/part。投影不是恢复执行的许可。旧 `session.resumed` 是独立严格白名单，映射端不可把内部新增事实直传到旧页，不能扩大旧 wire。

## 所有者与事件顺序

```text
HTTP / stdio → hello 固定版本、能力交集 → 原键校验 → 原连接下的 Agent → CLI CommandInbox
Host → Main SessionResidentHub 复核真实进程、workspace 和 lease → 执行 Host → 原 Worker
     → TaskRealtimeBus 按 workspace + task + run 路由镜像和控制，不签发会话写权
派生命令 → 服务清除外来关联号，按能力注入一次性关联 → CLI 校验命令和 CAS
         → 物化 child → 反向 bindChild → 原父代确认 → 侧聊首输入
Source Manager 发布物理连接 → Registry 换 logical session → Main 复核原路由和下一代 → 端口 ACK
```

- shared 只校验单条消息。当前代、跨请求授权、重复及迟到结果由上述所有者判断；既不记录连接、租约、队列或命令账，也不替调用端重试。桌面连续投递，手机可重放，复用同一执行与序列。
- 关联键保留原串：空串、首尾空白或 NUL 非法，不替调用方修剪为另一条合法路由。`workspaceIdentity` 仍按约定规范化，键取 `workspaceIdentity?.trim() || workspacePath`，不把实际路径换成身份。显示文本与用户输入不套用 ID 规则。
- 不新增字段、能力、方法、版本或子路径。根入口保留既有旧协议及 External API，v4 与 resident 仍各走原公开子路径；只复用同义的叶子 schema，不能从旧协议反向加载 v4 命令聚合入口。server 专有扩展仍由 server 定义。

## 可重复验收

1. **外部 API**：用 stdio、HTTP 和终端客户端分别协商 v1/v2；shared 默认仍只列六组。v1 不公布或启用 `sessions.write`，v2 仍要求声明与可用能力相交；未知能力保留在不支持列表，合法的服务端扩展名不受静态六组限制。ACK 和 `server/info` 都拒绝启用未公布的能力，ACK 还拒绝同一能力同时受支持和不受支持。不得把失败握手当成可用连接。
2. 对 `sessions/list` 过滤、读、创建、停止、压缩、输入、审批、事件读取与订阅/取消，逐一提交合法 ID、首尾空白、NUL 及超出原上限的请求 ID 字段；非法业务键须在调用 Host 前拒绝。`sessions/stop` 仍要求原执行 ID。输入正文保留空白；成功创建仍要求实际会话 ID。用污染 ID 的结果或事件不得得到另一条有效关联。订阅生效参数与请求上限一致（轮询 10..60000 ms，1..1000 条，时长 10..3600000 ms）。
3. **派生绑定**：在原 `forkAssistant`、`createSelectionSideSession` 之外，只允许非空父会话的 `editUserQuery` 且 `payload.replacementKind === "createSelectionSideSession"` 携带 `residentChildBindingId`。用 `target: { rowId: 1, entityId: "row" }`、`newText: "/side test"`、合法 `baseRevision`、`baseLogEpoch` 和该 kind 走 `parseCommandEnvelope` 应通过。父为空、普通编辑、缺 kind、仅正文像侧聊、错误类型、其他命令或缺 CAS 均拒绝。缺关联号仍走旧路径；通过 schema 不授予写权。
4. **只读租约**：同一批 acquire、read、双向 resync、完整帧及分片分别经 resident 与私有 `execution/route` 解码；非法 lease、越界水位、缺请求号、混合读写字段不能借外层类型通过。旧 owner 回执可缺写租约；订阅可省 options，resync 的 `base: null` 与首次订阅无 base 不混用。只读方法白名单与目标复核仍独立，目标错配须可回错误；大帧正文沿用 v4 candidate，不再解析快照。
5. **运行租约**：针对同一 workspace、task 和 run 依次申请、发布、控制、释放。申请与目标共同检查 workspace key、`runId === traceId`；向请求号、owner、task、run 或 trace 加空白/NUL 均不得命中原代。远端 Hook 审核请求和投递均需 workspace 身份。缺身份或其他错误不得因加上 `requesterHostId` 而通过。用同名新进程重放旧回执，由总线核对原对象。
6. **Source**：原路由 A 以 generation 1 连接，A→B 使用新句柄和 generation 2；重复句柄、换代声称首代、负数或非整数、污染的 source/session/attachment/request 键均拒绝。首连复用已有合法代，未绑定的描述符仍可省略工作区；绑定及端口要求原工作区。合法形状的过时代、错误 Host 或另一 Source 由 Main/Registry 继续拒绝，而非由 shared 猜测。
7. **导出兼容**：从原入口读取 v4 物理版本和旧协议版本，前者与 v4 同源，后者不变；同一 CreateWorkflow 显示载荷含插值名或留白在两个入口得到相同结果，未知扩展 kind 不能触发对象原型方法。服务端对既有参数 schema 的 `shape`、`extend`、`safeExtend` 和 `omit` 保持可用。

## Wave 3.7 静态对照

- **第 1–2 项**：[共享协议](../../packages/shared/src/zcode-protocol/external-api.ts)列出默认六组，版本与公开扩展见[稳定外部 API](./stable-external-api.md)。`externalApiWorkspaceTargetSchema` 兼容解析会修剪 `workspaceIdentity`，不证明原值合法；[控制面 §11](./external-api-control-plane.md)的 [dispatcher](../../packages/server/src/external-api/dispatcher.ts) 在参数解析前核对原始目标。
- **第 6 项**：[共享校验](../../packages/shared/src/validation.ts)允许连接描述符省略工作区；绑定请求、`remote` attachment scope 和渲染端口载荷要求路径与身份。重连帧只校验句柄不同、代为大于 1 的整数等单帧条件；[Main](../../packages/desktop/src/main/desktopRemoteSessions.ts)对照原 Host、Source、工作区和前代加一。跨帧时序见[远端重连](./remote-source-authority-reconnect.md)，传输准入见 [Source Authority](./source-authority-reconnect.md)。
