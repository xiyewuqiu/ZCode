# 稳定外部 API：hello/能力协商与 stdio/HTTP 双 transport

> 状态：执行中（2026-12-26）。上位规格：`docs/specs/desktop-agent-evolution.md` §7「稳定外部 API」。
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

协议实现与 schema 单一来源：`packages/shared/src/zcode-protocol/external-api.ts`，
通过 `@zcode/shared` 导出。传输层/服务端实现位于 `packages/server/src/external-api/**`。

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

服务端维护支持的协议版本区间 `[min, max]`，当前为 `[1, 1]`。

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
- 核心方法 `server/info` 不依赖能力，任何成功握手都可用。

当前切片公布并实现的能力：

| 能力 | 方法 | 说明 |
| --- | --- | --- |
| `sessions.read` | `sessions/list`、`sessions/read` | 会话摘要与会话投影只读 |
| `sessions.write` | `sessions/create`、`sessions/stop`、`sessions/compact` | 经既有 v4 命令面执行的最小会话生命周期写操作（见 §4） |
| `events.read` | `events/read` | 会话事件追加日志的只读分页 |
| `events.subscribe` | `events/subscribe`、`events/unsubscribe` | 基于既有事件源的有界轮询订阅与推送（见 §4.1） |
| `input.write` | `input/send` | 向既有会话发送文本输入 |
| `approvals.respond` | `approvals/respond` | 应答既有待审批交互 |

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
| `handler_failed` | handler 抛出的非协议错误 | `method`（message 截断） |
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
  auth.ts        HTTP bearer token 解析与常量时间校验
  http.ts        node:http 服务器：/v1/hello + /v1/rpc + /v1/events（SSE）
  stdio.ts       NDJSON stdio 服务器：必须先 hello，再顺序处理请求并推送订阅帧
```

- 两个 transport 复用同一个 `establishExternalApiConnection`、`dispatchExternalApiRequest`
  和 `ExternalApiHandlers`；transport 只负责鉴权/绑定/帧解析/写回，不解析业务参数、
  不复制业务 handler。
- 业务 handler 是 `IZCodeAgentService` 的薄适配：只做参数校验、workspace 允许列表检查、
  稳定投影与 v4 command 信封构造，不实现会话/权限/队列逻辑。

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
  `unauthorized`→401、`capability_unavailable`/`workspace_forbidden`→403、
  `method_not_found`→404、`payload_too_large`→413、`handler_failed`/`internal_error`→500、
  其余客户端错误→400。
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
| `sessions/stop` | `sessions.write` | `workspace`、`sessionId`、`expectedForegroundExecutionId?`、`commandId?` | `sessionId` + command ACK 状态 | `sendConversationCommandV4`（`stop` 信封，停当前 turn） |
| `sessions/compact` | `sessions.write` | `workspace`、`sessionId`、`commandId?` | `sessionId` + command ACK 状态 | `sendConversationCommandV4`（`compact` 信封） |
| `events/read` | `events.read` | `workspace`、`sessionId`、`afterSeq?`、`limit?` | 事件列表稳定投影 | `IZCodeAgentService.readSessionEvents` |
| `events/subscribe` | `events.subscribe` | `workspace`、`sessionId`、`afterSeq?`、`limit?`、`pollIntervalMs?`、`maxEvents?`、`maxDurationMs?` | 订阅创建结果（`subscriptionId` + 生效上限） | 同上，按窗口轮询 `readSessionEvents` |
| `events/unsubscribe` | `events.subscribe` | `subscriptionId` | `{ subscriptionId, closed }` | 订阅管理器取消（按连接归属校验） |
| `input/send` | `input.write` | `workspace`、`sessionId`、`text`、`inputId?`、`requestedDelivery?` | `inputId` + command ACK 状态 | `sendConversationCommandV4`（`sendText` 信封） |
| `approvals/respond` | `approvals.respond` | `workspace`、`sessionId`、`interactionId`、`answer`、`commandId?` | command ACK 状态 | `sendConversationCommandV4`（`resolveInteraction` 信封） |

安全/一致性约束：

- `workspace` 目标统一为 `{ workspacePath, workspaceIdentity?, remoteSessionId? }`，
  先过允许列表，再传给既有服务；`workspaceIdentity` 缺省时由服务按现有规则解析，
  外部 API 不手写 identity 格式。
- `sessions/read` 的 `pendingApprovals[].interactionId` 取既有投影的 permission
  `requestId`（与 v4 `resolveInteraction.interactionId` 同源）；`options[].optionId`
  原样来自既有权限选项，外部 API 不生成/猜测可选项。
- `input/send` 的 `inputId` 映射为 v4 `sendText` 的 `commandId`（幂等键与 turn inputId
  对齐）；`approvals/respond` 用 `commandId` 作为 `resolveInteraction` 的幂等键。
  `clientId` 统一加 `external:` 前缀以归属到外部连接，不冒充桌面/手机客户端。
- 写操作返回既有 `CommandAck.status` 的稳定枚举（`accepted|duplicate|noop|rejected|stale|failed`）
  与可选 `reasonCode/message`；`rejected/stale/failed` 不隐藏，保留给调用方决策。
- `sessions/create` 的 `workspaceId` 按 Workspace Identity 规则取
  `workspace.workspaceIdentity?.trim() || workspace.workspacePath`（本地路径 fallback），
  不手写远程 identity 格式；`sessionId` 可选预分配，`firstInput` 只暴露文本面
  （不暴露附件/模型选择/配置切换），`commandId` 作为 `createSession` 幂等键。
- `sessions/stop` 只映射 v4 `stop` 命令（停止当前 turn），`expectedForegroundExecutionId`
  可选传递 CLI 的 stale-stop 保护；不暴露运行时生命周期 stop/restart/ensureReady。
- `sessions/compact` 映射 v4 `compact` 命令且省略 `modelSelection`，由 CLI 在接收边界
  固定当前 Session Selection，不借此暴露配置面。
- `sessions/create` 的 `accepted`/`duplicate` 结果必须带实际 `sessionId`（结果 schema 强校验）；
  其余状态透传 `reasonCode/message`。
- 无法安全映射的会话命令明确不提供（见 §5）：`sessions/fork` 需要 CAS
  `baseRevision`/`baseLogEpoch` 与 conversation row target，属于内部行目标语义；
  `sessions/close` 在 v4 命令面无对应（只有 legacy `session/close` 服务方法），
  不直调内部实现绕过 CommandInbox。两者调用返回 `method_not_found`。
- 外部 API 不声明 trusted-host-relay，不暴露附件上传、文件系统、终端、插件/工作流写入口。

### 4.1 事件订阅语义（轮询式有界推送，不宣称实时）

事件源现状：`IZCodeAgentService.readSessionEvents` 是对 CLI/runtime 事件日志的请求-响应读取，
没有可用于外部 API 的现成推送流。因此 `events.subscribe` **复用它做轮询**，不复制会话/事件
状态，也不宣称“实时”：

- 一个订阅只绑定一个 `workspace` + `sessionId`；同连接可创建多个订阅，帧用
  `subscriptionId` 隔离。`afterSeq` 缺省为 0，只推送 `seq > cursor` 的事件，游标随推送
  单调推进（乱序由 seq 排序 + 水位去重）；客户端断线后可用最后收到的 seq 作为
  `afterSeq` 新建订阅续读，但服务端不持久化订阅状态、不提供自动重连。
- 显式有界参数（`.strict()`，多余字段拒绝）：
  - `limit`：单次轮询最多读取条数，`1..500`，缺省 100；
  - `pollIntervalMs`：轮询间隔，`10..60000`，缺省 1000；首次轮询延迟一个间隔，保证
    `external-response` 先于任何 `external-event` 写回；
  - `maxEvents`：订阅累计推送上限，`1..1000`，缺省 1000；达到后发
    `external-subscription-closed(max_events)`；
  - `maxDurationMs`：绝对存活上限，`10..3600000`，缺省 300000（5 分钟）；到期发
    `external-subscription-closed(max_duration)`。
- 背压：每个订阅只有一个顺序循环，`await sink.emit(frame)` 完成后才安排下一轮轮询；不积攒
  事件内存队列。轮询异常结束订阅并发 `closed(poll_failed)`（message 截断 1024）；传输写回
  失败或连接关闭时静默清理（不写关闭帧）。`events/unsubscribe` 只按同一 `connectionId`
  归属取消，跨连接返回 `closed: false`；取消不额外发关闭帧。
- 延迟上限约等于 `pollIntervalMs`；若未来 runtime 提供真正事件流，可在保持
  `external-event` 帧形状与订阅参数不变的前提下替换 `readEvents` 实现，无需改契约版本。

## 5. 尚未暴露的 API 与 transport 能力（明确不假装完成）

以下能力**没有**在 ack 中声明，也没有对应方法；调用未知方法返回 `method_not_found`，
调用未声明能力的方法返回 `capability_unavailable`：

- 会话写面：已提供的最小集合是 `sessions/create`、`sessions/stop`（仅停当前 turn）、
  `sessions/compact`（见 §4）。其余仍未暴露：恢复/fork/关闭/重命名/归档/置顶/删除项目数据、
  goal 操作、运行时生命周期 stop/restart/ensureReady。其中：
  - `sessions/fork` 明确不做：v4 `forkAssistant` 需要 CAS `baseRevision`/`baseLogEpoch`
    与 conversation row target，并涉及 Host 受管 worktree 预留；暴露会把内部行目标与
    CAS 版本面固化进稳定外部契约。
  - `sessions/close` 明确不做：v4 命令面无 close（仅 legacy `session/close` 服务方法），
    直调该服务方法会绕过 CommandInbox 的串行 admission；外部 API 不直调内部实现。
  - `sessions/stop` 不覆盖运行时生命周期 stop/restart/ensureReady（同样的统一收口前提）。
- 队列面：查看/编辑/重排/删除队列项、`sendQueuedNow`、`setAutoDrain`、steer/guide 控制。
- 配置面：模型/思考深度/协作模式/权限模式切换、provider/账号配置、MCP/插件设置。
- 事件面：真实事件源推送/WebSocket、跨会话 fan-in 单订阅、事件类型过滤、服务端订阅持久化与
  自动重连（当前 `events.subscribe` 是基于 `readSessionEvents` 的轮询 + `afterSeq` 客户端
  续读，见 §4.1）；无推送时的降级仍是 `events/read` 分页。
- 附件面：附件上传 begin/chunk/commit/abort、附件读取/预览、视频预览源。
- 其他域：workspace 文件/终端/git、插件与技能管理/安装、已保存工作流、自动化任务、
  browser-use、MCP UI / app tools、bot 回调。
- Transport 限制：HTTP 无 TLS 终止（仅本机回环）、无多用户/账号认证、无 CORS/浏览器
  `EventSource` 支持承诺（`/v1/events` 是 POST + Authorization 头，不是浏览器 EventSource
  的 GET cookie/bearer 模式）、无远程（非回环）绑定；stdio 仍按行串行处理请求，无请求并发
  乱序执行（订阅帧是在顺序处理响应之间穿插推送的）。
- 构建入口：`packages/server/tsup.config.ts` 已声明 `entry-external-http` / `entry-external-stdio`
  入口；远程单文件 bundle 是否纳入另行接线（本轮不构建、不改构建流程）。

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
  `dispatcher.ts` / `subscriptions.ts` / `handlers.ts` / `auth.ts` / `http.ts` / `stdio.ts` /
  `index.ts`。
- `packages/server/src/entry-external-http.ts`、`packages/server/src/entry-external-stdio.ts`：
  独立入口。
- 测试：`packages/server/test/externalApi.test.ts`（共享契约、dispatcher、订阅轮询/上限/背压/
  取消/清理、HTTP SSE 与 stdio 推送端到端、能力冻结/不兼容错误、会话生命周期写面到 v4 命令
  的映射与未暴露方法 `method_not_found`），已登记到 `scripts/engineering-test-files.json`。

### 门禁与已知缺口

- `packages/server/src` 与 `packages/shared/src` 在 `architecture-policy.yaml` 中均为
  `managed: false`，按现有规则新增源码文件会命中 `unmanaged-new-file`。本项不改 policy，
  需在 `exceptions` 增补一条 `unmanaged-new-file` 例外列出上述新源码文件（测试文件已被
  规则的 `TEST_LIKE` 排除，无需列入）；模块所有者后续收编 `server`/`shared` 为 managed 时删除。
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
- 定向命令：工程测试运行器只执行新增测试文件（见最终报告实际结果）；
  `node scripts/architecture/architecture-check.mjs check --changed` 静态确认新文件
  policy 缺口（预期仅 `unmanaged-new-file`，由 §7 说明）。
