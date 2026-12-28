# 稳定外部 API：hello/能力协商与 stdio/HTTP 双 transport

> 状态：执行中（2026-12-27）。上位规格：`docs/specs/desktop-agent-evolution.md` §4.1、§7「稳定外部 API」。
> 本文是该里程碑的契约与当前最小正确切片说明；未实现项在 §5 明确列出，不假装完成。

## 1. 目标与边界

- 面向**第三方客户端**提供一套稳定、可版本化的外部 API，不复用内部桌面/手机协议的 wire 细节。
- 双 transport 共享同一份消息/能力契约与同一份业务 handler：
  - **HTTP**：独立入口与独立端口（默认 `3031`），不挂载 Web/WS RPC/静态资源。
  - **stdio**：独立入口，NDJSON 帧；stdout 只承载协议帧，日志全部走 stderr。
- 外部 API 只暴露稳定的会话、输入、事件、审批操作面；业务事实仍由现有
  `IZCodeAgentService` / CLI runtime / 权限代理拥有，外部 API 不持有第二套会话状态。
- 写操作（输入、审批）只构造现有 v4 command 信封并调用既有
  `sendConversationCommandV4`，继续经过 owner/lease、`CommandInbox` 串行 admission、
  权限 broker 与本地安全策略；外部 API 不直接决策权限、不直接写会话库/文件/事件日志。
- 不修改内部旧协议（`zcode-hello` / `zcode-hello-ack`、v4 `hello`/`clientHello`）与
  `packages/shared/src/zcode-protocol-v4/**`；外部 API 有独立的 `external-*` 消息类型。

## 2. 传输无关契约

基础信封和版本化操作 schema 来自 `packages/shared/src/zcode-protocol/external-api.ts`，
通过 `@zcode/shared` 导出。服务端实现及下文明确标注的可选扩展位于 `packages/server/src/external-api/**`。
扩展复用通用信封和既有字段 schema，只经显式能力交集启用；v2 的停止参数和版本协商以 shared 为准，内部 V4 协议不变。

### 2.1 消息信封

全部消息为 JSON 对象，带 `type` 判别字段：

```ts
type ExternalHelloMessage = {
  type: "external-hello";
  protocolVersion: number;      // 客户端支持的最高版本
  minProtocolVersion?: number;  // 客户端可接受的最低版本，缺省 = protocolVersion
  clientId: string;             // 连接级客户端身份（用于归属，不参与路由）
  clientVersion?: string;
  capabilities?: string[];      // 客户端声明要实现/使用的可选能力名
};

type ExternalHelloAckMessage = {
  type: "external-hello-ack";
  connectionId: string;         // 本次连接 id；握手后能力固定绑定到它
  protocolVersion: number;      // 协商结果
  serverVersion: string;
  capabilities: string[];       // 服务端在本连接上提供的全部稳定能力
  enabledCapabilities: string[];// 本连接实际启用的能力（客户端声明 ∩ 服务端支持）
  unsupportedCapabilities: string[]; // 客户端声明但服务端不认识/不支持的能力
};

type ExternalRequestMessage = {
  type: "external-request";
  id: string | number;          // 连接内请求关联 id
  method: string;               // 稳定外部方法名（见 §4）
  params?: unknown;
};

type ExternalResponseMessage = {
  type: "external-response";
  id: string | number;
  result: unknown;
};

type ExternalErrorMessage = {
  type: "external-error";
  id?: string | number;         // 握手错误无 id；请求错误携带请求 id
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
};

// 服务端推送帧（仅 events.subscribe 订阅产生；HTTP 走 SSE data，stdio 走 NDJSON 行）
type ExternalEventNotificationMessage = {
  type: "external-event";
  subscriptionId: string;       // 订阅创建结果返回的 id，用于多订阅隔离
  event: ExternalApiEvent;      // 与 events/read 相同的事件稳定投影
};

type ExternalSubscriptionClosedMessage = {
  type: "external-subscription-closed";
  subscriptionId: string;
  reason: "max_events" | "max_duration" | "connection_closed" | "cancelled" | "poll_failed";
  message?: string;             // 仅 poll_failed 等诊断信息，有界截断
};
```

### 2.2 版本协商与降级

服务端维护支持的协议版本区间 `[min, max]`，当前为 `[1, 2]`。`/v1/hello`、`/v1/rpc`、`/v1/events` 是传输路由，不表示协商结果。v2 将 `sessions/stop` 的原执行 ID 从可选变为必需，且该方法的会话、命令和执行 ID 均按原串校验。只有双方版本区间都包含 v2 才可选 v2。

- `sessions.write` 是 `create/stop/compact` 不可拆分的能力组。协商为 v1 时不公布、不启用整组，显式声明进入 `unsupportedCapabilities`；dispatcher 对组内方法统一返回 `capability_unavailable`，不进入 Host。其余组不变。v2 仍需三项 handler 均可用并经双方显式能力交集授权；带首输入仍另需 `input.write`。
- 两种传输按同一顺序验收：v1 降级不授予该组 → v2 握手与 `server/info` 一致 → 缺目标返回 `invalid_request` 且不创建 scope → 真实事件读取或订阅提供原令牌 → 指定原目标提交一次。丢 ACK 只查原键；同号异意图命中原摘要返回 `rejected/proto.commandConflict`，不把冲突或 `unknown` 当成可重试许可。

1. 客户端 hello 必须先通过 schema 校验；`minProtocolVersion > protocolVersion` 视为
   `invalid_request`（结构化错误，附字段名）。
2. 协商版本 = `min(client.protocolVersion, server.max)`。
3. 当协商版本 `< max(client.minProtocolVersion, server.min)` 时**不静默降级**，返回结构化
   `incompatible_protocol` 错误；`details` 固定包含：
   - `clientProtocolVersion`、`clientMinProtocolVersion`
   - `serverMinProtocolVersion`、`serverMaxProtocolVersion`
   - `reason`: `"client_too_old"`（客户端最高版本低于服务端最低）或
     `"client_too_new"`（客户端最低版本高于服务端最高）
4. 协商成功时 ack 的 `protocolVersion` 即协商结果。新服务端支持旧客户端（包含旧客户端在
   `capabilities` 中缺省/不认识的能力时不崩溃），只要版本区间有交集即可降级工作。
5. ack 写入 `connectionId`；之后的请求必须使用该连接，服务端把 `protocolVersion` 与
   `enabledCapabilities` 固定在该连接上，**会话中途不能升级/变更能力或协议版本**。
   要获得新能力必须重新握手建立新连接。
6. 旧服务端（未实现外部 API）不返回合法 `external-hello-ack` / 返回 `external-error`；
   客户端必须把非约定响应映射为本地结构化错误（`incompatible_server` / `handshake_failed`），
   不得当作成功或静默重试内部协议。服务端无法改写旧服务端行为，但本契约保证所有错误响应
   使用 `external-error` + 稳定 `code`，旧客户端可按 code 识别不兼容。

### 2.3 能力集合

- 能力名是稳定的点分命名空间字符串（如 `sessions.read`）。列表可扩展；客户端不要求实现
  全部能力，只声明自己要用的能力。
- 服务端 ack 的 `capabilities` 是本连接可用的完整列表；`enabledCapabilities` 是客户端声明
  与服务端支持的交集；未声明的能力不启用（最小客户端只获得核心方法）。
- 客户端声明了服务端不认识的能力名：不报错、不崩溃，原样进入
  `unsupportedCapabilities`，其余能力照常协商。
- 每个方法可声明 `requiredCapability`；未启用时返回 `capability_unavailable`（附
  `method` 与 `requiredCapability`），不能由单次请求临时绕过。
- 核心方法 `server/info` 不依赖能力，返回与 hello 一致的版本、能力和连接快照。两个入口用同一公开方法白名单；禁止原型查找、动态内部 RPC 或注入未登记方法。该能力的全部必需 handler 和对应服务端口都已接线才可公布，配置的 `supportedCapabilities` 只能再收窄，不能凭配置扩权。

当前操作面：

| 能力 | 方法 | 说明 |
| --- | --- | --- |
| `sessions.read` | `sessions/list`、`sessions/read` | 会话摘要与会话投影只读 |
| `sessions.write` | `sessions/create`、`sessions/stop`、`sessions/compact` | 仅 v2，按整组授权，经既有内部 V4 命令面执行（见 §4） |
| `events.read` | `events/read` | 会话事件追加日志的只读分页 |
| `sessions.resume` | `sessions/resume` | 服务端可选扩展，临时只读挂接、恢复当前投影与事件水位 |
| `sessions.rename` | `sessions/rename` | 服务端可选扩展，显式改名；`sessions.write` 不自动获得 |
| `commands.read` | `commands/read` | 服务端可选扩展，查询原命令裁决，不触发重发 |
| `events.subscribe` | `events/subscribe`、`events/unsubscribe` | 真实事件源的有界推送（见 §4.1） |
| `input.write` | `input/send` | 向既有会话发送文本输入 |
| `approvals.respond` | `approvals/respond` | 应答 owner 当前 permission 交互，不授权模式切换 |
| `queue.read` | `queue/read` | 从独立 V4 初始快照读取队列与 CAS 版本 |
| `queue.write` | `queue/edit`、`queue/reorder`、`queue/delete`、`queue/sendNow`、`queue/setAutoDrain` | 显式队列命令，不能由 `input.write` 推导 |
| `interactions.read` | `interactions/read` | owner 待答权限与非敏感用户提问的白名单投影 |
| `interactions.respond` | `interactions/respond` | 仅非敏感 userInput；不授予 permission 应答权 |

### 2.4 结构化错误

所有协议级失败统一为 `external-error`，`error.code` 稳定、可在不发版本的情况下新增
`details` 字段；`message` 只供人读：

| code | 场景 | 典型 details |
| --- | --- | --- |
| `incompatible_protocol` | 版本区间无交集 | 客户端/服务端版本区间、`reason` |
| `invalid_request` | 消息/参数 schema 不合法、`min > max` | `issues`（有界字段级列表）、`method` |
| `method_not_found` | 未知方法 | `method` |
| `capability_unavailable` | 方法所需能力未在握手时启用 | `method`、`requiredCapability` |
| `unauthorized` | HTTP 缺少/错误 bearer token | 无（不泄漏 token） |
| `connection_not_found` / `connection_expired` | HTTP 连接 id 不存在/过期 | `connectionId` |
| `workspace_forbidden` | 目标 workspace 不在服务端允许列表 | `workspacePath` |
| `payload_too_large` | 请求体/行超过上限 | `limitBytes` |
| `handler_failed` | 非协议异常，不向外转发内部异常原文 | `method` |
| `command_outcome_unknown` | 写请求递交后未取得匹配裁决；不等于执行失败，不可自动重试 | `commandId`、`sessionId`（创建时为 null） |
| `event_gap` | 事件缺口无法在有界窗口内修复，或同一序号对应不同事件 | `afterSeq`，须恢复快照 |
| `internal_error` / `invalid_response` | handler 返回值不符合契约 schema | `method`、`issues` |

## 3. 双 transport

### 3.1 共享层（不复制业务 handler）

```text
packages/server/src/external-api/
  types.ts       连接、handler 定义、上下文
  errors.ts      ExternalApiRequestError（handler → 结构化错误）
  connections.ts HTTP 连接注册表（内存、TTL、固定握手快照）
  dispatcher.ts  establishExternalApiConnection + dispatchExternalApiRequest
  subscriptions.ts 有界轮询订阅管理器（游标/上限/背压/生命周期，与 transport 无关）
  handlers.ts    createExternalApiServiceHandlers（薄适配 IZCodeAgentService）
  handlers-support.ts 会话与待答交互的对外投影、基于同一投影的应答校验
  auth.ts        HTTP bearer token 解析与常量时间校验
  http.ts        node:http 服务器：/v1/hello + /v1/rpc + /v1/events（SSE）
  stdio.ts       NDJSON stdio 服务器：必须先 hello，再顺序处理请求并推送订阅帧
```

- 两个 transport 复用同一个 `establishExternalApiConnection`、`dispatchExternalApiRequest`。v1 请求 `sessions.write` 组方法时，错误附 `requiredCapability: "sessions.write"` 和 `minProtocolVersion: 2`；升级需以支持 v2 的 hello 和原执行 ID 重新发起明确操作，不能自动重试。
- 两端共享 `ExternalApiHandlers`；transport 只负责鉴权/绑定/帧解析/写回，不解析业务参数、
  不复制业务 handler。
- 业务 handler 是 `IZCodeAgentService` 的薄适配：只做参数校验、workspace 允许列表检查、
  稳定投影与 v4 command 信封构造，不实现会话/权限/队列逻辑。
- 队列读取、交互读取与应答共用 `withOwnerSnapshot`：确认观察者仍属当前代后才调用 `consumeObservation` 回调，
  等回调完成或失败后在 `finally` 释放观察者。投影与应答校验不管理观察者生命周期。

### 3.2 HTTP transport

- 独立入口：`packages/server/src/entry-external-http.ts`，独立端口：
  `ZCODE_EXTERNAL_API_PORT`（默认 `3031`，与内部 Web/RPC 的 `PORT=3030` 分离）。
- 绑定地址：`ZCODE_EXTERNAL_API_HOST`，缺省 `127.0.0.1`；只允许回环地址
  （`127.0.0.1` / `::1` / `localhost`），非回环拒绝启动（fail-closed）。
- 认证：强制 `Authorization: Bearer <token>`，所有路由（含 `/v1/hello`）都要校验。
  token 来自 `ZCODE_EXTERNAL_API_TOKEN`；未配置时进程启动生成随机 token 并只输出到
  stderr 一次日志，不写入 stdout、不落盘。token 比较使用恒定时间比较。
- 路由：
  - `POST /v1/hello`：请求体为 `ExternalHelloMessage`，返回 `external-hello-ack`；
    版本不兼容返回 HTTP 400 + `external-error`（`incompatible_protocol`）。
  - `POST /v1/rpc`：必须带 `x-zcode-external-connection-id` 头，请求体为
    `ExternalRequestMessage`；返回 `external-response` 或 `external-error`。
    该路由是一次性请求，不提供事件推送出口；提交 `events/subscribe` 返回
    `capability_unavailable`（必须改走 `/v1/events`）。
  - `POST /v1/events`：必须带 bearer token 与 `x-zcode-external-connection-id` 头，请求体为
    `ExternalRequestMessage` 且 `method` 必须是 `events/subscribe`（其他方法 400
    `invalid_request`）。校验/能力/参数/workspace 失败时仍返回普通 JSON 错误 + 对应 HTTP
    状态码；成功后返回 `200 text/event-stream`（SSE）长连接：
    - 每条帧为 `event: <type>\ndata: <JSON>\n\n`，依次写出 `external-response`
      （订阅创建结果）、若干 `external-event`，最后可跟 `external-subscription-closed`；
    - 一次 SSE 流只承载一个订阅；连接断开/客户端取消/响应关闭时 abort 该流作用域并清理订阅；
    - 写回遵守 `res.write` 背压（等待 drain），响应头写出前最多暂存 16 帧，超限中止流，
      不建立无限内存队列；
    - 订阅达到 `maxEvents`/`maxDurationMs` 或轮询失败时写 `external-subscription-closed`
      并结束 SSE 流；`events/unsubscribe` 仍可经 `/v1/rpc` 提前取消。
  - 其他路径/方法：404 + 结构化错误；不挂载静态资源、WebSocket、内部 `/ws` 或 `/api`。
- 连接注册表只存在进程内存：握手成功登记连接与固定能力快照，默认绝对 TTL 1 小时；
  过期/不存在返回结构化 `connection_not_found` / `connection_expired`。
- 请求体上限 1 MiB（与现有物理帧口径一致），超限返回 `payload_too_large`。
- HTTP 状态码只表达传输结果，错误语义以响应体 `error.code` 为准：
  `unauthorized`→401、`capability_unavailable`/`workspace_forbidden`/`fault.sessionResident.readonly`→403、
  `method_not_found`→404、`event_gap`/`command_outcome_unknown`→409、`payload_too_large`→413、
  `handler_failed`/`invalid_response`/`internal_error`→500、其余客户端错误→400。
- workspace 范围：入口默认只允许 `ZCODE_SERVER_WORKSPACE`（缺省 `process.cwd()`）；
  请求指向其他 workspace 时在 handler 进入服务前拒绝（`workspace_forbidden`）。

### 3.3 stdio transport

- 独立入口：`packages/server/src/entry-external-stdio.ts`；启动时把
  `console.log/info/warn/debug` 重定向到 stderr，stdout 只写协议帧。
- 帧格式：一行一个 JSON 消息（NDJSON，兼容 CRLF）。上限 1 MiB；超限返回
  `payload_too_large` 并关闭协议连接。
- 首条消息必须是 `external-hello`；成功回 `external-hello-ack`，失败回 `external-error`
  后停止处理（非 0 退出由入口负责）。握手前出现其他消息一律 `invalid_request`。
- 握手后按行顺序串行处理 `external-request`；写回顺序与请求到达顺序一致。
- 握手成功后为连接创建唯一事件出口：`events/subscribe` 的订阅帧以普通 NDJSON 行
  （`external-event` / `external-subscription-closed`）插入响应帧之间推送，帧内携带
  `subscriptionId` 区分多个订阅；所有输出（响应 + 推送）经同一条串行写队列，避免并发
  写坏 NDJSON，`write` 背压时等待 `drain`。stdin EOF/错误、`dispose` 或进程信号时
  abort 连接作用域清理全部订阅，不尝试写关闭帧。
- stdio 不额外要求 bearer token：stdin/stdout 管道由父进程独占创建，继承现有
  `zcode-server` stdio 入口的进程边界；不监听网络。

## 4. 最小正确切片的操作面

| 方法 | 需要能力 | 参数（schema 校验） | 结果 | 既有实现委托 |
| --- | --- | --- | --- | --- |
| `server/info` | 无 | `{}` | 协议版本、服务版本、连接 id、能力快照 | 连接握手快照 |
| `sessions/list` | `sessions.read` | `workspace`、`limit?`、`sessionIds?` | `sessions[]` 稳定摘要 | `IZCodeAgentService.listSessions` |
| `sessions/read` | `sessions.read` | `workspace`、`sessionId`、`messageLimit?` | 会话摘要 + 投影（含 `pendingApprovals`） | `IZCodeAgentService.readSession` |
| `sessions/create` | `sessions.write` | `workspace`、`sessionId?`、`firstInput?`（仅 `text`）、`commandId?` | `sessionId?` + `inputId?` + command ACK 状态 | `sendConversationCommandV4`（`createSession` 信封） |
| `sessions/stop` | `sessions.write` | `workspace`、`sessionId`、`expectedForegroundExecutionId`（必填）、`commandId?` | `sessionId` + command ACK 状态 | `sendConversationCommandV4`（`stop` 信封，仅停指定前台执行） |
| `sessions/compact` | `sessions.write` | `workspace`、`sessionId`、`commandId?` | `sessionId` + command ACK 状态 | `sendConversationCommandV4`（`compact` 信封） |
| `sessions/resume` | `sessions.resume` | 同 `sessions/read` | `sessions/read` 结果 + `eventEpoch`、`eventSeq`、`stateRevision`、`activeTurnId?` | `subscribeConversationV4` 后 `readSession`，结束释放作用域 |
| `sessions/rename` | `sessions.rename` | `workspace`、`sessionId`、`title`（去空后 1..256）、`commandId` | `sessionId` + command ACK 状态 | `sendConversationCommandV4`（`renameSession`） |
| `commands/read` | `commands.read` | `workspace`、`sessionId`（创建用 null）、`commandId` | `commandId`、`status`（含 `unknown`）、可选 `reasonCode`、`sessionId`、`inputId` | `queryConversationCommandsV4` 单键查询 |
| `events/read` | `events.read` | `workspace`、`sessionId`、`afterSeq?`、`limit?` | 事件列表稳定投影 | `IZCodeAgentService.readSessionEvents` |
| `events/subscribe` | `events.subscribe` | `workspace`、`sessionId`、`afterSeq?`、`limit?`、`pollIntervalMs?`、`maxEvents?`、`maxDurationMs?` | 订阅创建结果（`subscriptionId` + 生效上限） | 同上，按窗口轮询 `readSessionEvents` |
| `events/unsubscribe` | `events.subscribe` | `subscriptionId` | `{ subscriptionId, closed }` | 订阅管理器取消（按连接归属校验） |
| `input/send` | `input.write` | `workspace`、`sessionId`、`text`、`inputId?`、`requestedDelivery?` | `inputId` + command ACK 状态 | `sendConversationCommandV4`（`sendText` 信封） |
| `approvals/respond` | `approvals.respond` | `workspace`、`sessionId`、`interactionId`、`answer`、`commandId?` | command ACK 状态 | `sendConversationCommandV4`（`resolveInteraction` 信封） |
| `queue/read` | `queue.read` | `workspace`、`sessionId` | `sessionId`、`revision`、`autoDrain`、`pauseReason?`、`items[]`（`queueItemId`、`kind`、`text`、`state`、`locked`） | 一次性只读 V4 snapshot.queue |
| `queue/edit` | `queue.write` | `workspace`、`sessionId`、`commandId`、`queueItemId`、`newText` | `sessionId` + ACK | `editQueueItem`，只改正文，不提交 editorId、不解他人锁 |
| `queue/reorder`、`queue/delete`、`queue/sendNow`、`queue/setAutoDrain` | `queue.write` | `workspace`、`sessionId`、`commandId`、`baseRevision`；前三者带 `queueItemId`，重排另带 `beforeQueueItemId`（null 为末尾）；自动续跑只带 `autoDrain` | `sessionId` + ACK | `reorderQueueItem`、`deleteQueueItem`、`sendQueuedNow`、`setAutoDrain` |
| `interactions/read` | `interactions.read` | `workspace`、`sessionId` | `sessionId`、`interactions[]`（id、类型、提示、可选项、是否可输入、用户问题） | 一次性只读 V4 snapshot.pendingInteractions |
| `interactions/respond` | `interactions.respond` | 同审批；`commandId` 必填 | 同审批 | 经同一 `resolveInteraction` 交给 broker |

安全/一致性约束：

```text
HTTP / stdio → 外部 hello 固定能力 → 公开方法 + 严格 schema + 可信目标
  写 → Host terminal-client 绑定 external:<clientId> → 既有会话精确归属校验 → sendConversationCommandV4
     → CLI lifecycle / CommandInbox → ACK（未知则按原键只读查询）
  队列/交互读取 → 先监听，再订阅 → 匹配 ACK/首帧/epoch → 裁剪投影 → 释放观察者
  恢复 → 独立只读 V4 订阅 → 现存 runtime 的快照和事件水位 → 释放该观察者
  订阅 → 独立只读 V4 订阅 → 通知唤醒同一事件读循环 → 有界补洞 → 写回完成再推进游标
```

- 无 handler 的握手不公布能力。生产写入必须由绑定的 scope 提交，不能回退到基础服务。按真实端口裁剪：无查询端口不公布查询，无订阅/退订/帧或生命周期端口不公布观察能力；无 scope 的嵌入端只支持基础只读和轮询。核验 Host hello 的版本、模式和连接归属；写前解析完整命令与 payload，写后验证 ACK 结构、幂等键和关联结果。查询只接受单个精确匹配结果。
- 既有会话经 Host `listSessions({sessionIds:[id]})` 精确确认归属，不以调用方的 `sessionId` 或同名目录猜测。生产 `sessions/read` 与 `events/read` 复用只读挂接，避免冷会话直接读取空 runtime。队列 CAS 仅使用调用者已读 V4 `revision`，不得用 `runtime.stateRevision`、服务端最新版本代填或自动重试。队列文本编辑遵循 CLI 原有无 CAS 规则，锁、忙闲、提升与 staleness 全由 CLI 裁决。
- 交互应答先在同一作用域核验当前快照的 ID、种类、选项和回答形状；不得跨会话、跨类型、代答敏感输入、授权模式切换或转发 Hook/插件安装交互。不输出原始 input、detail、权限 response、编辑者或配置；校验不是裁决，竞态仍由 broker 处理，ACK 不证明选项已生效。

- 工作区由宿主配置，不信任调用方自报身份。独立入口的路径白名单只允许本机：规范路径命中且 `workspaceIdentity` 缺省或等于本地路径，禁止 `remoteSessionId`；归一后以配置路径传给服务。嵌入端允许显式注入远端完整目标，`workspacePath`、非空 `workspaceIdentity`、`remoteSessionId` 须全部匹配，原样路由。空白名单拒绝所有目标。会话返回值按 `workspaceKey` 和 `sessionId` 校对，不能拿 worktree cwd 代替键。
- 生产入口在服务内建立 `terminal-client` / `web-remote-replayable` 作用域。每个观察者独立，避免同 topic 相互替换。恢复经 Host 既有冷订阅，不直接调用旧 `resumeSession`、`ensureSessionReady`、运行时 stop/restart，不重发输入、不触发接管。`eventSeq` 来自同一快照的 `runtime`，不是 v4 帧序号，`activeTurnId` 不是 stop 的 `expectedForegroundExecutionId`。
- 调用方生成并保存 `commandId`（输入为 `inputId`）与原始意图；请求 id 不是幂等键。命令仅递交一次，未知结果先查原键，查询不可用、无记录或回执不匹配均不得推断成功或可重发。外部端不维护第二本命令账；不保证任意命令跨重启去重或检测同键改意图。
- `sessions/read` 与 `sessions/resume` 共用 `pendingApprovals` 投影。旧 `pendingPermissions` 也记录等待用户输入的工具；即使带有允许/拒绝选项，V4 归为 `userInput` 的 `AskUserQuestion`、`ExitPlanMode`、`McpElicitation` 也不列作权限审批。应答仍以当前 owner 的唯一 `permission` 交互为准，不由旧投影授权。
- `pendingApprovals[].interactionId` 取既有投影的 permission
  `requestId`（与 v4 `resolveInteraction.interactionId` 同源）；`options[].optionId`
  原样来自既有权限选项，外部 API 不生成/猜测可选项。旧读投影 `allow_once`、`allow_project` 与 V4 的 `allowOnce`、`allowAlways` 存在固定命名差异；仅应答时在当前 owner 同时给出对应 ID 和种类且唯一时映射。绝不按显示文字、序号或只按种类匹配，`allowSession` 不等于项目授权。
- `input/send` 的 `inputId` 映射为 v4 `sendText` 的 `commandId`（幂等键与 turn inputId
  对齐）；`approvals/respond` 用 `commandId` 作为 `resolveInteraction` 的幂等键。
  `clientId` 统一加 `external:` 前缀以归属到外部连接，不冒充桌面/手机客户端。
- 写操作返回既有 `CommandAck.status` 的稳定枚举（`accepted|duplicate|noop|rejected|stale|failed`）
  与可选 `reasonCode/message`；`rejected/stale/failed` 不隐藏，保留给调用方决策。
- `sessions/create` 的 `workspaceId` 按 Workspace Identity 规则取
  `workspace.workspaceIdentity?.trim() || workspace.workspacePath`（本地路径 fallback），
  不手写远程 identity 格式；`sessionId` 可选预分配，`firstInput` 只暴露文本面
  （不暴露附件/模型选择/配置切换），`commandId` 作为 `createSession` 幂等键。
- `sessions/stop` 在 HTTP/stdio 入口比内部兼容协议更严格：调用方必须带上原执行的 `expectedForegroundExecutionId`，例如同会话 `events/read` 或订阅所见 `turn.started.payload.foregroundExecutionId`。执行 ID 缺失、空白、含 NUL、带首尾空白或超过 256 字符时返回 `invalid_request`，不打开作用域。没有执行 ID 的工作不支持外部停止。不得以 turn ID、命令键或请求到达时的前台执行补位；不暴露运行时生命周期 stop/restart/ensureReady。

```text
调用方保留原执行 ID → sessions/stop → existing-only 归属核验 → CommandInbox → runtime 比对原 ID
  同号重投即使已淘汰去重记录，仍只指向原 ID；换轮 → noop/guard.stopTargetChanged，不改目标
  裁决未知 → 仅按原 sessionId + commandId 查询；不自动重发，不重新取当前轮
```

- 会话命令与查询的 `sessionId`、`commandId`、`inputId` 按 V4 原串校验，禁止经 trim 合并两个不同键。`fault.command.outcomeUnknown` 与 `fault.command.queryUnavailable` 都不能证明副作用失败：直接回执转 `command_outcome_unknown`，原键查询返回 `unknown`；明确的 `noop`、`stale`、`rejected` 与已确认失败仍保留原裁决。
- `sessions/compact` 映射 v4 `compact` 命令且省略 `modelSelection`，由 CLI 在接收边界
  固定当前 Session Selection，不借此暴露配置面。
- `sessions/create` 的 `accepted`/`duplicate` 结果必须带实际 `sessionId`。原请求带 `firstInput` 时还必须收到 `result.input.inputId === commandId`；缺失或不匹配一律返回 `command_outcome_unknown`，保留原键且不重发。未带 `firstInput` 的空会话允许成功回执省略 `input`，不补造 `inputId`。其余状态仍透传 `reasonCode/message`。
- 无法安全映射的会话命令明确不提供（见 §5）：`sessions/fork` 需要 CAS
  `baseRevision`/`baseLogEpoch` 与 conversation row target，属于内部行目标语义；
  `sessions/close` 在 v4 命令面无对应（只有 legacy `session/close` 服务方法），
  不直调内部实现绕过 CommandInbox。两者调用返回 `method_not_found`。
- 外部 API 不声明 trusted-host-relay，不暴露附件上传、文件系统、终端、插件/工作流写入口。

### 4.1 事件订阅语义（通知唤醒 + 有界读取）

- 两个生产入口都挂接 `subscribeConversationV4`，只把该 topic、该 subscriptionId 的 `onDynamicConversationFrame` 当作唤醒信号；不外发内部帧，不把 v4 序号当作 `afterSeq`，不用没有对称退订的旧 `session/subscribe`。连接或实例失效结束观察，不静默换代。嵌入端未注入作用域时只支持原有轮询，不公布恢复和命令查询。
- `events/read` 和推送唯一来源均为 `readSessionEvents` 的真实事件。CLI `readProtocolSessionEvents` 对 `limit` 取尾页；不能直接以最后序号跳过头部。过滤非目标会话、排序、按序号和事件 ID 去重，缺前序时扩大读取窗口（最多 4096 条），只取游标之后的连续前页。仍有缺口或身份冲突则返回 `event_gap`，订阅以 `poll_failed` + `event_gap` 结束，不编造事件。未消费的页留在 owner。
- 水位只适用于同一运行实例、同一投递序列。`sessions/resume` 附带不透明 `eventEpoch`，由真实 workspace/会话、运行实例、订阅日志代际和投递种类派生，不含 V4 序号；已协商 `sessions.resume` 的调用方可在 `events/read`、`events/subscribe` 连同最后已消费的 `afterSeq` 原样回传。重新 hello 后也必须重新协商能力。同代从下一条补读；代际不符、游标超前或已知水位内事件缺失返回 `event_gap`（HTTP 409），须重新恢复快照。兼容只带 `afterSeq` 的 v1，但裸序号无法证明跨重启连续性。不是持久化 journal 的无损流。
- 首帧在订阅 ACK 前到达时按有界窗口暂存，按该 scope 的 topic、subscriptionId、logEpoch、快照会话与 seq 校验重组。挂接中断即释放 scope；HTTP TTL/取消、stdio EOF/输出失败都终止观察，迟到 ACK/读结果不发布。事件推送和结束帧都等待各自创建响应写完。

- 一个订阅只绑定一个 `workspace` + `sessionId`；同连接可创建多个订阅，帧用
  `subscriptionId` 隔离。`afterSeq` 缺省为 0，只推送 `seq > cursor` 的事件，游标随推送
  单调推进（乱序由 seq 排序 + 水位去重）；客户端断线后可用最后收到的 seq 作为
  `afterSeq` 新建订阅续读，但服务端不持久化订阅状态、不提供自动重连。
- 显式有界参数（`.strict()`，多余字段拒绝）：
  - `limit`：单次轮询最多读取条数，`1..500`，缺省 100；
  - `pollIntervalMs`：补读间隔，`10..60000`，缺省 1000；订阅响应先于事件。通知只标记一次待补读，不并发读取，不积压内部帧；
  - `maxEvents`：订阅累计推送上限，`1..1000`，缺省 1000；达到后发
    `external-subscription-closed(max_events)`；
  - `maxDurationMs`：绝对存活上限，`10..3600000`，缺省 300000（5 分钟）；到期发
    `external-subscription-closed(max_duration)`。
- 背压：每个订阅只有一个顺序循环，`await sink.emit(frame)` 完成后才安排下一轮轮询；不积攒
  事件内存队列。轮询异常结束订阅并发 `closed(poll_failed)`（message 截断 1024）；传输写回
  失败或连接关闭时静默清理（不写关闭帧）。`events/unsubscribe` 只按同一 `connectionId`
  归属取消，跨连接返回 `closed: false`；取消不额外发关闭帧。
- 显式取消也结束对应 SSE 响应。HTTP 过期、流断开、stdio 关闭及达到上限均移除监听、定时器和所属观察者，不停止任务。

### 4.2 关闭、权限与能力边界（v1 兼容）

```text
HTTP 注册表 TTL / 请求断开 ─┐
stdio 管道结束 / 出错 / 信号 ─┴→ 终止连接或流 → 取消该作用域的等待和推送 → 释放 Host facade
订阅管理器：创建 → 等本请求响应写完 → 串行读写 → 等待末帧 → 结束
               └────────── 任一未结束阶段可静默取消 ─────────┘
```

- 连接和事件出口的取消信号同时生效。一次订阅对应一个独立观察者；同一会话允许多订阅，不把请求关联 id 当作去重键。活动订阅 ID 冲突不得替换原订阅。按 `connectionId + subscriptionId` 首次取消返回 `closed: true`，重复、跨连接或已结束返回 `false`；取消、断流和重复 dispose 不重复释放，不再写等待中的末帧。管理器 dispose 后拒绝迟到的注册。已提交命令不重发、不撤销；创建回执的输入 ID 必须匹配原命令键。
- stdio 只持有一个连接级取消源，输入结束、输出关闭/失败或 dispose 立即停止准入并解除背压等待，不等待悬挂的 Host 应答。协议致命错误与输出失败走入口既有退出清理。HTTP 关闭与监听并发时也须收口；握手到期而尚未发出响应头的请求返回结构化 `connection_expired`，不返回空的成功响应。
- 未配置任何有效工作区时只提供核心方法。订阅和取消必须同时接线，订阅管理器释放后新握手不再宣告推送；存量连接的握手快照不改写，但不再准入新订阅。能力只依赖该方法组实际需要的端口：队列写经绑定命令面和调用方版本，不要求快照读取；审批与交互应答必须可读 owner 快照。禁止将未接线的能力退回基础写端口。
- `sessions/read`、恢复和交互投影都排除权限模式切换选项；无可选项的权限不作为可应答审批展示。拒绝歧义选项、不允许普通提问能力代答 `plan_approval` 或敏感输入。事件分页和推送保留交互事件的序号、类型与关联标识，裁掉权限原始输入、选项响应、问题正文和用户回答，不以事件读取旁路交互权限。
- `events/read` 与 `events/subscribe` 在同一分页出口按单条事件投影，不修改 owner 事件，不按工具名、是否见过前序事件或调用方的其他能力放宽。真实 `AskUserQuestion` 的问题可见于调度与模型工具输入，答案、备注和预览可见于通常不带工具名的结果。即使只读取结果所在的一页，也必须应用同一规则：
  - `permission.requested/resolved`、`userInput.requested/resolved` 仅保留 `requestId`、`toolCallId`。`tool.updated` 仅保留已知阶段 `kind`、`toolName`、`toolCallId`、`assistantMessageId`、`parentToolCallId`、`childToolCallId`；批次另可带 `toolCallIds`、`successCount`、`errorCount`。不转发 `input`、`result`、`display`、进度文本、错误详情、原始载荷或未知扩展。
  - `model.streaming` 只保留已知 `kind`、`assistantMessageId`、`partId`、`toolCallId`、`toolName`、`done`、`providerExecuted`；仅 `text_delta` 和 `reasoning_delta` 保留字符串 `delta`。`tool_input_start/delta/end`、`tool_call` 及未知阶段均不透出参数或片段。`message.upserted.toolCalls` 中的调用只保留 `id/name`，工具类型的 `part.started/upserted` 只保留分片与调用标识、工具名和类型，`part.delta` 的 `input/output` 不保留增量正文。
  - 不吞事件、不重排或重编号，保留顶层 `turnId`、`eventId`、`seq` 等原关联字段。普通消息正文、非工具应答和 `turn.started.payload.foregroundExecutionId` 不因裁剪而改变。
- 回归场景：受限端口/空授权集合的握手、模式选项与计划审批隔离、创建回执错键、交互事件双出口脱敏、背压期间取消和重复清理、stdio 在挂接或输出等待期间断开、HTTP 监听期间关闭及挂接期间过期。

### 4.3 生产入口与准入边界（2026-12-27）

```text
HTTP 配置路径 → Source Server.resolveWorkspace → 可信项目键 ┐
stdio 配置路径 → 独立本机 Host（不接收桌面代理身份）       ├→ 固定能力交集 → terminal-client
HTTP 注册表握手 / stdio 管道寿命 ──────────────────────────┘        │
  观察 → 先监听 → 校验 ACK + 同路由 initial → 只读快照/真实事件 → 释放观察者
  写入 → 同一 Host 的 SourceSessionWrites → 原命令面 → CommandInbox / broker → 原键裁决
```

- 路径白名单是对外契约，不能把 HTTP 的本地路径当作 Source Server 内部项目键。只用宿主配置路径解析，失败拒绝启动；不接受调用方替换身份。stdio 不继承桌面代理权限。两端可用 `ZCODE_EXTERNAL_API_CAPABILITIES`（逗号分隔）收窄真实可用能力；未设置沿用已接线集合，空值仅留核心，未知名称不扩权。带 `firstInput` 的创建同时要求 `sessions.write` 和 `input.write`，空创建仍只需前者。
- 两端都按握手寿命向既有 scope 注入同一进程的 Agent 写权所有者；不能按请求、观察者或自报 clientId 交接写权。HTTP 断开单条 RPC/SSE 不等于注销握手；HTTP 到期/删除/关服及 stdio EOF/错误/释放终止该连接授权，已递交命令由 Host 结算，不另造队列或跨进程锁。HTTP 没有主动注销方法。
- Host 明确在准入前拒绝的 `fault.sessionResident.readonly` 原码返回 `external-error`（HTTP 403），不当作丢 ACK；其他无法证实是否递交的异常、错误关联或不相容的成功结果为 `command_outcome_unknown`（HTTP 409）。两者都不重试、不切换到裸服务。停止和交互应答先按 `existing-only` 核对现有会话；应答还须核实现存运行态，再绑定独立快照。拒绝许可别名歧义、过长反馈以及伪造的权限模式回执。
- 生产读取、恢复、订阅都必须收到并校验所属 initial 快照；不能凭 subscribe ACK 发布成功。每次事件读取后再核对原 runtime 身份和代际；运行时更换、失效或空洞即中止，不换源续读。通知仍只唤醒，不转发原始帧。
- 验收：两个同名客户端竞争同一会话时只允许原握手写；原握手只读挂接/释放后再写仍可用，竞争者收到 403 且底层命令计数不变。裁掉输入能力后禁止借创建执行文本。错误首帧、换代中的迟到事件不得发出成功；丢 ACK 只允许按原键查询，拒绝与未知均只调用一次。核实 HTTP 实际传递解析后的项目键、stdio 关闭时释放写权。

### 4.4 同源校验与可复验场景（2026-12-27）

```text
HTTP 连接头 / stdio 管道 → 固定 hello（版本 ∩ 已接线整组 ∩ 配置 ∩ 声明）
  ├─ 读 → 授权项目 + 会话原键 → terminal-client 观察者 → 初始快照（queue / pendingInteractions）
  │                                       └→ 同代 readSession → eventEpoch + eventSeq
  │                                           └→ 通知唤醒 / 定时补读 → 校验代际 → 写回 → 推进游标
  ├─ 写 → 严格参数 → 同一握手的 sourceSessionWrites → CommandInbox → CLI 队列 / 会话 / broker
  │                      ↑ 交互另验同一观察者的当前选项                     └→ 单次 ACK
  └─ 对账 → 原 workspace + (sessionId | null, commandId) → commands/query → 已确认裁决或 unknown
```

- shared 的六组核心能力和参数 schema 是双端共同契约；可选扩展只组合这些原串字段与已有 V4 标识，不另做 trim。握手只冻结上限，分派时整组仍须可用，不能替换或撤掉一个 handler 后继续部分写入。已建连接不会因补接端口自动扩权。`server/info` 不随服务端口变化而改写。HTTP SSE 的路由预检使用同一请求信封；错误保留合法请求 id。
- 会话列表只认请求的授权项目与所选 ID，不发布额外、重复或冲突身份的行。筛选键 `sessionIds[]` 受请求侧 256 字符上限约束；无筛选列表按共享响应契约原样返回合法历史 ID，不截断、不套用请求上限。工作树可有不同 cwd；明确返回的项目身份、远端句柄不得与绑定冲突。一次队列快照内每个 `queueItemId` 只能寻址一项，不对损坏快照去重或生成替代 ID。只读响应不持有写权。
- 交互列表与应答共用一份可选项过滤规则：同 ID 的多条交互全部不可应答（含与隐藏项重号）；旧名与规范名同时出现、保留选项与其种类不符、非法原串或模式切换均不可选。`approval` 的应答不能走 `userInput`；`userInput` 的 action、文本、单选不得混用。多题内容仍由 broker 按原问题解释。禁止在适配层推导授权结果。
- 直接 ACK 和单键查询均校验键、版本水位和结果归属。创建成功仅认全局桶中合法的实际会话 ID；普通输入成功仅认会话桶的同键 `inputAccepted`；`inputDisposition` 只表达输入处置失败，不能当成功。无结果的普通控制裁决按原状态返回。不相容的结果（包括派生、模式切换等未开放命令）、未决原因和查询不可用不构成成功证据。查询无原始请求正文，不能证明首发意图或据此补发；调用方仍须比对自己保存的预分配 ID 和首输入键。
- 观察者必须收齐与 ACK 匹配的首帧。生产端在开始订阅前固定已存在的 runtime 身份，首帧、会话读取和事件读取返回后复核同代；不同实例、已知水位内的短页缺尾、换代或取消都不能发布新成功。`eventSeq` 与 V4 `seq`、`revision`、`stateRevision` 互不代用。订阅时长包括等待响应、轮询和背压；截止后不再开始下一帧事件写入，已在写的帧结算后才写末帧。

复验步骤（同一组调用分别走 HTTP 和 stdio，记录结构化响应、底层命令次数及观察者释放次数）：

1. v2 同时声明全部能力；取 `server/info`，撤掉 `queue/sendNow` 或禁用其 handler，旧连接的 `queue/delete` 应为 `capability_unavailable` 且不进 Host，新连接不再公布 `queue.write`。原连接的 info 不变。v1 对 `sessions.write` 三项均拒绝，不能经带首输入的创建获得 `input.write`。
2. `sessions/list` 仅选 A，注入额外 B、同号两行或冲突的项目键，均为 `invalid_response`。不筛选时完整返回 257 字符的合法历史 ID，带首尾空白的响应键仍为 `invalid_response`；用同一长 ID 作筛选键则为 `invalid_request`。将任一会话、队列、选项、订阅或命令键改成前后空白或含 NUL，确认 `invalid_request` 且无作用域或写入。用 v2 创建带首输入会话、恢复、改名、发送、按原执行 ID 停轮、压缩；逐项检查信封、原键与单次 ACK，不调用 legacy 写面。
3. 令 `queue/read` 返回 revision 17，随后将 owner 推进到 18，再用 17 重排、删除、立即发送或切换自动续跑，透传 `stale` 而非补版本重试。编辑只送 `queueItemId/newText`，锁冲突透传。重复项的快照返回 `invalid_response`。交互中同时给出 `allow_once` 和 `allowOnce`，或让敏感输入与权限重号；两个别名及重号项均不展示、不发送。
4. 模拟 ACK 丢失、创建结果含非法 ID、查询错桶、查询端口抛错、成功结果带失败处置或越权类型。直写为 `command_outcome_unknown`，无可确认事实的查询为 `unknown`，查询不得增加写次数。明确的 `rejected/proto.commandConflict` 和 `failed/fault.command.inputDiscardedOnRestart` 保持不变。
5. 让首帧早于 ACK，分别在等待 ACK、恢复读取和事件补读时替换 runtime；旧结果不得出站，返回 `event_gap` 或订阅 `poll_failed`。已固定实例、读取后复核身份时原实例已不可查，也按缺口处理，不把内部异常转发给调用方。已知水位 3、游标 0、limit 3 时只返回 1、2，不能宣告追平。阻塞轮询或首个事件的写回直到截止，解除后只允许末帧；期间退订或断流则静默结束，观察者只释放一次。
6. 只声明事件读取与订阅，按 CLI 实际形状放入含问题的 `tool.updated/scheduled.input`、无工具名的 `result.content`（含答案、备注、预览）、`progress/error/raw` 及四种模型工具片段；同时覆盖工具消息副本和分片。分别从头读、从结果前一条 `afterSeq` 续读和从同游标订阅；JSON 整帧均不得含原始标记，关联键、顺序和数量一致，订阅仍按实际条数结束。混入普通文本、思考增量与 `turn.started`，确认正文与原执行 ID 完整，另一个合法授权连接仍可用该 ID 定向停轮。核对读取没有改写原事件或影响 owner 后续应答。

## 5. 尚未暴露的 API 与 transport 能力（明确不假装完成）

以下能力**没有**在 ack 中声明，也没有对应方法；调用未知方法返回 `method_not_found`，
调用未声明能力的方法返回 `capability_unavailable`：

- 会话写面：v2 提供的最小集合是 `sessions/create`、`sessions/stop`（仅停调用方指定的原前台执行）、
  `sessions/compact` 和独立授权的 `sessions/rename`（见 §4）。仍未暴露：写接管、fork/关闭/归档/置顶/删除项目数据、
  goal 操作、运行时生命周期 stop/restart/ensureReady。其中：
  - `sessions/fork` 明确不做：v4 `forkAssistant` 需要 CAS `baseRevision`/`baseLogEpoch`
    与 conversation row target，并涉及 Host 受管 worktree 预留；暴露会把内部行目标与
    CAS 版本面固化进稳定外部契约。
  - `sessions/close` 明确不做：v4 命令面无 close（仅 legacy `session/close` 服务方法），
    直调该服务方法会绕过 CommandInbox 的串行 admission；外部 API 不直调内部实现。
  - `sessions/stop` 不覆盖运行时生命周期 stop/restart/ensureReady（同样的统一收口前提）。
- 队列面：编辑锁申请/释放、批量配置变更、持久化、切换默认 steer/guide 策略；交互面：敏感输入、插件安装、工作区 Hook、权限模式变更。
- 配置面：模型/思考深度/协作模式/权限模式切换、provider/账号配置、MCP/插件设置。
- 事件面：原生逐帧直推/WebSocket、跨会话 fan-in 单订阅、事件类型过滤、服务端订阅持久化与
  自动重连（当前 `events.subscribe` 是通知唤醒 `readSessionEvents` + `afterSeq` 客户端
  续读，见 §4.1）；无推送时的降级仍是 `events/read` 分页。
- 附件面：附件上传 begin/chunk/commit/abort、附件读取/预览、视频预览源。
- 其他域：workspace 文件/终端/git、插件与技能管理/安装、已保存工作流、自动化任务、
  browser-use、MCP UI / app tools、bot 回调。
- Transport 限制：HTTP 无 TLS 终止（仅本机回环）、无多用户/账号认证、无 CORS/浏览器
  `EventSource` 支持承诺（`/v1/events` 是 POST + Authorization 头，不是浏览器 EventSource
  的 GET cookie/bearer 模式）、无远程（非回环）绑定；stdio 仍按行串行处理请求，无请求并发
  乱序执行（订阅帧是在顺序处理响应之间穿插推送的）。
- 构建入口：[Server 构建配置](../../packages/server/tsup.config.ts)单独声明 `entry-external-http` 和 `entry-external-stdio`。[远端单文件构建](../../packages/server/build-remote.ts)的入口是内部 `src/entry-stdio.ts`，不是外部 stdio 入口。独立入口的声明不能证明远端已开放[外部控制面](./external-api-control-plane.md)，也不是产物验证记录。

## 6. 兼容与版本规则

- 能力列表/方法新增在同一协议版本内通过 `capabilities` 与 `method` 扩展；客户端必须
  忽略未知能力名，并容忍响应中新增字段（未知 `details` 键不导致崩溃）。
- 任何破坏既有方法语义、参数 schema 或信封形状的变更都必须提升协议版本，并更新服务端
  支持区间；协商只在区间有交集时成功，否则返回 `incompatible_protocol`。
- 握手后的连接能力/版本不可变更；新能力必须新连接。
- 方法参数与结果 schema 为 `.strict()`，多余字段明确拒绝（`invalid_request`），避免
  旧服务端静默剥字段后执行部分语义。

## 7. 实现文件

- `packages/shared/src/zcode-protocol/external-api.ts`：消息/错误/操作 schema、能力常量、
  `negotiateExternalApiHello` 纯函数与错误详情格式化。
- `packages/shared/src/zcode-protocol/index.ts`：导出上述契约。
- `packages/server/src/external-api/types.ts` / `errors.ts` / `connections.ts` /
  `dispatcher.ts` / `subscriptions.ts` / `handlers.ts` / `handlers-support.ts` / `auth.ts` / `http.ts` / `stdio.ts` /
  `index.ts`。
- `packages/server/src/entry-external-http.ts`、`packages/server/src/entry-external-stdio.ts`：
  独立入口。
- 测试：`packages/server/test/externalApi.test.ts`（共享契约、dispatcher、订阅轮询/上限/背压/
  取消/清理、HTTP SSE 与 stdio 推送端到端、能力冻结/不兼容错误、会话生命周期写面到 v4 命令
  的映射与未暴露方法 `method_not_found`），已登记到 `scripts/engineering-test-files.json`。

### 门禁与已知缺口

- 现有实现文件由 `architecture-policy.yaml` 的 `wave2-stable-external-api-new-files` 例外覆盖；不接管整包。
- 新测试文件已登记到 `scripts/engineering-test-files.json`（本项未改该共享文件）。

## 8. 验证

- 纯函数/契约：`negotiateExternalApiHello` 的协议降级、无交集错误、未知能力忽略、
  `min > max` 拒绝、能力冻结语义。
- 共享 dispatcher：方法未找到、能力未启用、参数校验失败、handler 异常与返回值 schema
  校验、结构化错误形状。
- HTTP：独立端口/回环校验、token 必需（401）、hello 协商、`/v1/rpc` 复用同一 handler、
  连接不存在/过期、请求体超限、版本不兼容 400 结构化错误。
- stdio：首条必须是 hello、NDJSON 帧、无能力方法拒绝、未知能力不崩溃、握手成功后
  `server/info` 与业务方法返回。
- 订阅：游标分页/水位、`maxEvents` 与 `maxDurationMs` 关闭帧、轮询失败关闭帧、背压等待上一帧
  写回完成才继续轮询、多订阅按 sessionId 隔离、跨连接 unsubscribe 拒绝、sink abort/stdio
  dispose/HTTP SSE 断开清理订阅；HTTP `/v1/events` 强制鉴权、拒绝非 subscribe 请求、SSE
  帧顺序（response → event → closed）且流在 closed 后结束；stdio 推送帧与响应共用串行写队列。
- 生命周期写面：`sessions/create` 生成 `createSession` 信封（`workspaceId` 身份优先/路径
  fallback、`sessionId=null`、`clientId=external:<id>`、可选 `firstInput`），结果强校验
  accepted/duplicate 必须带 `sessionId`；`sessions/stop`/`sessions/compact` 生成 `stop`/
  `compact` 信封并透传 ACK 状态；参数 `.strict()` 拒绝多余字段；未声明 `sessions.write`
  返回 `capability_unavailable`；`sessions/close`/`sessions/fork` 返回 `method_not_found`。
- 停轮：无执行 ID 或被规范化的标识在 Host 调用前拒绝；复用原事件的执行 ID，模拟换轮后同号重投且去重记录已淘汰，仍只送原目标并透传 `noop`。丢 ACK、未决回执或查询无记录不得改停后继轮，明确失败不误报未知。
- 双端同声明与裁剪后的 handler：握手、`server/info` 一致；未接线能力、内部方法和原型名不可调用。相同路径不同远端、旧连接和冒充本机身份在调用服务前拒绝。
- 回归覆盖：裁剪服务端口不宣告能力、错绑握手和错误 ACK 不旁路、队列版本与权限/用户应答隔离、早到初始帧、换代续读拒绝、SSE 取消/过期、stdio 断流及迟到 ACK 回收。
- 冷恢复不发命令；改名与输入只走绑定的命令面，丢失 ACK 只查原键；覆盖尾窗截断、重复/错序、不可修复缺口、真实通知唤醒和取消释放。以上为验收目标，不代表已执行通过。
