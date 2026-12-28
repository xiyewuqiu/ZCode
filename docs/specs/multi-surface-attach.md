# 多端挂接同一执行会话

依据 [中央执行 §4.1.0](desktop-agent-evolution.md)、[驻留会话 §13](session-resident-attach.md)、[稳定 External API](stable-external-api.md)。挂接是查看已有任务，不是恢复一次执行，更不是接管。下文是产品约束与待运行验收，不是运行记录。

## 入口与权限

- 独立 Web 的 `/` 仍是完整工作台。根路径 `/?attach=sess_example` 打开单会话观察页；浏览器可显式追加 `&mode=interactive` 请求交互。`attach` 必须是 1–256 个 ASCII 字母、数字、下划线或连字符；不能夹带重复键、配对参数、凭据、片段或任意目标地址。多目录须用 `workspace` 指定 URL 编码的完整工作区键，单目录可省略。它只在当前 Source 已声明的清单内精确选择，不传逻辑端点、不按裸路径猜远端。无匹配、歧义、非法请求或不存在的会话不能打开工作台或创建草稿。
- 每代经 `/ws` 的同一 Surface 完成握手及项目核实，再用 `listSessions({sessionIds:[id]})` 定向读取持久身份。只接受唯一同 ID、同工作区键、无冲突端点的结果。工作区键是 `workspaceIdentity?.trim() || workspacePath`；`workspacePath` 保留已核实的执行目录。交互是上限而非授予，Agent 驱动的子会话只能观察。定向页只发布选中线路，复用共享 `V4PaneConversationProvider` 和 `SessionPane`，不启动 Root、工作区初始化、后台草稿、自动已读或审批代理。
- 观察页无输入、附件上传、停止、审批、编辑、工作区回退或接管。服务边界默认拒绝，包括未识别 RPC、间接任务写、设置同步、重试初始化及旧回调；只放行握手、观察所需的事件、订阅、补帧、历史和只读查询。定向交互页也只允许对原会话提交 V4 命令；页面不代发，不提供新建或跨会话写。订阅、首帧、UA 和 URL 都不能证明持有写权。无桌面查权或接管调用。
- [Android](../mobile-remote-control-android.md) 正式包仍只承载历史远控。Debug 的独立根入口另接受精确 `/?attach=<id>`，仅限单目录只读。扫码、粘贴、恢复、主文档重定向与历史项共用原生白名单；不能借同源导航去掉参数、切换会话或进入交互模式。Activity 旋转保存的状态必须同时保留最初获准的 `entryUrl` 与当前位置：当前位置仍经该入口复核才恢复活动页；当前位置已被清空但存在失败状态时只恢复失败页，不重新加载原入口。原生不保留会话事实或在最近链接中记录定向地址。
- CLI `zcode attach sess_example --read-only`、`zcode attach sess_example`、`zcode --service --list-sessions` 使用启动环境指定的回环 External API（默认 3031），不连接 Web 端口、不另起 App。终端只允许显式文本；审批在授权端操作。`input.write` 不等于 owner；首输入创建还需 v2 `sessions.write`。已知可交互种类（包括兼容摘要 `user`）按本连接最后一次成功绑定判断；未知种类只能定向观察，不参与最近任务选择。拒绝被归一化的错误目标、错键回执和变更后的工作区指针。

## 所有者与恢复顺序

```text
Android Page / 浏览器 → 同源 server-info → SDK Surface 物理代 → Host hello / clientHello
  → 核验项目、会话 → 注册本代代理 → workspaceConnectionRegistry → SessionDataLayer.acquire
  → subscribe → ACK 激活 → 已应用 base 续传 / snapshot → 原 SessionLease 下展示
CLI / TUI → 回环 hello 能力交集 → sessions/resume 或 sessions/read → events/read 补至水位
  两端显式操作 → 原连接、原目标复核 → Source 既有写门 → CLI CommandInbox → 原键回执
  失联 → 封旧代 → Web 前台恢复或手动重连 / TUI 手动 /reconnect → 重新核实、只补读
  关闭 → 撤观察者、释放连接资源；不调用 stop，不替服务释放 owner
```

1. SDK 管物理代，页面只持既有连接槽和逻辑目标；共享 V4 管订阅、水位、缺口与命令对账。只有当前订阅已应用的投影能参与写判断。当前定向连接的明确 `fault.sessionResident.readonly` 立即将原入口收窄成观察；拒写不等于掉线，不重试、不自动升级。旧代拒绝、回执与帧不能改变新页；认证、来源或身份变更卸下旧内容。断网只保留最后真实画面，撤销所有交互（包括 portal）。
2. 终端 HTTP 握手持有自己的连接 lifetime，不以取消 HTTP 请求模拟注销。只从原工作区、新握手、新快照、新游标开始恢复；旧代 `afterSeq`、去重表、输入和指令不随重连迁移。只读、明确拒写和未确认的输入跨重连不得升级；查询仅用原命令号，不把超时当作失败。无 `eventEpoch` 的旧服务不伪造代号，已提供的代际校验不能消失。
3. 执行、审批与排队事实归原服务和 CLI；桌面归属仍由 SessionResidentHub 裁决，独立 Source 仍按原 Agent 与连接 lifetime 裁决。不新增权限查询、消息队列、状态仓库、租约、协议字段或 SDK 方法。

## 验收矩阵

| 场景 | 观察点与预期 |
| --- | --- |
| C3-W1 冷挂接 | 两个同路径不同身份的工作区；不选、错选、重复参数、空 ID、回包错键均不发布。选中后只有原端点一个 topic，换序不改投，任务不存在不启动草稿。 |
| C3-W2 只读与拒写 | 同任务开工作台、观察和定向交互页。观察页等到历史、待审批、附件及工具卡完整呈现，尝试 Escape、回车、拖放、重试初始化及旧对话框；核对所有业务写 RPC 为零。交互页被另一端明确拒写后仍能补帧，后续操作及重连均不重送。 |
| C3-W3 断线 | 扣住旧 ACK、首帧和写回执，交错前后台、BFCache、网络恢复与取消。只发布新代理；无 base 取快照，缺口只做同订阅修复。旧拒写不能降级后继，旧按钮不能答复。更换主体、项目或会话身份不保留旧投影。 |
| C3-A 原生 | Debug 扫码打开单目录观察页，换 ID、去参数、改端口、追加模式、换旧远控都不放行；重试只开原地址，旋转和通知不重发。正式包全部拒绝独立地址。 |
| C3-T 终端 | 校验 workspace 被调用方改写、未知种类、显式只读、写拒绝、未知回执及重连。记录 hello、读取与写次数，拒绝后只读、原键只查一次、重连无输入或停止；快照含新代时不拼旧历史。 |

## C3 当前实现合同

本节把上面的产品约束落到当前源码真实入口，避免把历史远控、桌面 Host 或猜测中的协议当成挂接实现。

### 真实 attach 入口

- Web 与 Android Debug 入口是 `packages/web/src/main.tsx` 的根页面 `/?attach=<sessionId>`。入口只接受 `attach`、可选 `workspace` 和可选 `mode=interactive`；普通根路径仍进入 `Root`。`packages/web/src/platform/webAttachment.ts` 负责目标清单核验、`listSessions({ sessionIds: [id] })` 定向读取、共享服务注册和物理代重连；`webAttachmentSession.ts` 是定向会话的服务收窄层。可复用的无 UI 入口位于 `packages/web/src/session-attach/index.ts` 与 `controller.ts`：它只解析同源根 URL，并把同一套 server-info、Surface SDK、目标核验和 `bindWebAttachment` 暴露成显式 `connect/reconnect/disconnect/dispose`，供 Web 与 Android Debug 壳调用。
- Web 的 `/ws` 连接由 `@zcode/client` 的 `createSurfaceServiceAccess({ kind: "websocket", url })` 持有。页面每次连接都取得新的 generation 和 hello `connectionId`，不会把物理代当成 `remoteSessionId`，也不会缓存或迁移旧 lease。Android Debug 复用同一页面和同源 `/ws`；正式历史远控不经过此入口。`packages/client/src/session-attach/controller.ts` 仅编排这个既有 SDK 槽的单次绑定、代际检查和错误状态，不创建第二个连接协议、租约、快照或命令队列。
- Terminal 的真实入口是 `run.ts` 动态调用 `terminal-attachment/controller.ts` 的 `runAttachedTerminal`：`zcode attach <sessionId>`、`zcode attach <sessionId> --read-only`、`zcode --service --list-sessions`，以及带 `--service` 的既有 `--resume`/`--continue`/`--prompt` 路径。`terminal-attachment/client.ts` 只连接启动环境的 loopback External API（默认端口 3031），不连接 Web `/ws`，不启动本地 App。

### 权限边界与只读/写权判定

- 会话事实的唯一 owner 是原 Source/CLI runtime；Web、Android 和 Terminal 只持有当前物理代的观察投影。`workspaceIdentity?.trim() || workspacePath` 是身份 key，`remoteSessionId` 只标识已核实的逻辑 route；任何 Surface 都不能用裸路径、URL、UA、订阅 ACK、ready 或 `input.write` 推导 owner/lease。
- Web 定向页默认 `readOnly=true`。`mode=interactive` 只表达请求交互，不授予写权；会话种类为只读 child、Source 回传 `fault.sessionResident.readonly` 或当前 route 失效时，代理立即收窄为只读。观察页没有输入、附件上传、停止、审批、设置同步、初始化重试、自动已读或接管入口；交互页仅能送原会话 `sendText`、`resolveInteraction` 或 `stop`，且仍由既有 Source 写门裁决。
- [终端客户端](../../apps/zcode-cli/packages/cli/src/terminal-attachment/client.ts)先核对 `input.write` 和本次绑定的 `sessionKind`，未知种类和只读 child 只能观察。未绑定时创建并发送首输入另需 v2 `sessions.write`。已绑定输入使用新的 `inputId`，创建使用 `commandId`；只有原键及会话匹配的 `accepted` / `duplicate` 才确认受理。明确的 `failed` 或只读拒写封写而不查账，普通 `stale` / `noop` 只裁决本条命令。结果未确认时，若原连接仍可查询，按[原命令键](./command-admission.md)至多查一次；仍不确定则保留 `unknown`，不重投。
- 既有 lease 不由 Surface 创建、续租、释放或迁移。拒写是权限状态，不是断线；重连仅重新握手、重新读取原 workspace/会话和补事件水位。若写结果未知，重连保持只读封锁，必须用户重新 attach 后再决定下一次输入。

### 验收场景（可重复观察）

1. **C3-W1 冷挂接**：准备同路径不同 `workspaceIdentity` 的 Source，打开无效、重复参数、错 workspace、空/错 ID 的 Web URL 和 `zcode attach`；预期不发布工作台或草稿，服务端没有写 RPC。有效链接只发布选中的 route/topic，`listSessions` 只出现一次且回包 session/workspace/route 全匹配。
2. **C3-W2 只读/拒写**：同时打开完整工作台、Web 观察页、Web `mode=interactive` 和 Terminal `--read-only`。观察页触发回车、Escape、拖放、重试初始化、审批/停止快捷键；预期所有业务写 RPC 为零。交互页或 Terminal 被 Source 明确拒写后仍可读历史和补帧，后续输入、附件、停止与自动重试均为零。
3. **C3-W3 断线/重连**：在首帧、事件 gap 和输入回执等待时断网或关闭旧 ACK；恢复后只接受新 generation/新 External API connection 的 snapshot 与游标，旧代 frame、ACK、拒写不得影响新页。新代无 epoch 不能伪造 epoch；写回执 unknown 不携带旧输入重送。
4. **C3-A 原生**：Android Debug 只能从同源根 URL 打开单目录只读挂接；去掉 `attach`、换 ID、换端口、追加未知参数或切到旧 `/remote` 全部拒绝。正式历史远控不因同源导航获得独立 attach。
5. **C3-T 终端**：在握手前改写 workspace path、identity 或 remoteSessionId，服务端不得收到请求；未知/只读种类只能观察。分别注入只读拒写、原键 `failed` 与丢 ACK：前两者查证次数为零，只有未确认结果可按原键查证至多一次；`/reconnect` 使用固定原 workspace 和新 connection，不发送旧输入、`stop` 或原 lease 操作。

## C3 实现闭合合同（2026-12-27）

本节是当前 C3 实现的唯一补充合同，先于代码变更生效；它不新增传输、租约、消息队列或权限查询协议。

- `@zcode/client` 顶层入口同时导出 `createSurfaceServiceAccess` 和 `createSessionAttachController`。前者只拥有单个 Surface 的物理连接槽、generation、hello/clientHello 能力交集和 stale connection 防护；后者只编排连接前目标准备、单飞绑定、closing/closed、取消及重连，不持有 session、snapshot、订阅、命令或 lease 状态。
- Web/Mobile attach 的固定顺序是：同源 `/api/server-info` → `webTarget` 精确选择 workspace route → 新的 Surface `/ws` 物理代 → Host hello 校验 `web-remote-replayable`/`replayable` 与声明能力 → clientHello 回报客户端认识且 Host 已声明的能力 → 当前代 `listSessions({ sessionIds: [id] })` 核验 session/workspace/route → 注册当前代代理。任何一步换代或身份冲突都撤销当前代，不发布半成品。
- `workspaceIdentity?.trim() || workspacePath` 是稳定 workspace key；`workspacePath` 继续作为真实执行 cwd；`remoteSessionId` 是已核实逻辑 endpoint，不能当作 connectionId、授权凭据或 owner 标识。请求、回执、事件和退订必须同时匹配当前 generation、workspace path、workspace key、remoteSessionId 与 sessionId。
- 根路径 `/?attach=<id>` 默认 `readOnly=true`；`mode=interactive` 只表达原会话交互请求，不授予写权。最终权限必须是入口限制、`sessionKind`、Source 写门和 Session Resident fault 的交集：入口只可收窄，`fault.sessionResident.readonly`/`ownerUnavailable` 到达后立即收窄并保留观察，不自动 takeover、不重试、不跨代升级。
- 定向代理只允许原会话观察所需的握手、历史、补帧、订阅、附件读取与查询；交互请求最多是原会话 `sendText`、`resolveInteraction`、`stop`。创建/恢复/关闭其他会话、附件写、设置同步、初始化重试、审批接管、未知动态 RPC 和任意旁路 service 均在服务边界拒绝；隐藏 UI 不能替代服务层拒绝。
- Terminal 继续使用既有 loopback External API 和 `sessionKind`/`sessions.write` 判定，Web/Client 不复制 Terminal 协议。`input.write` 不等于 owner；超时、断线、无 ACK 或跨代回执保持 `unknown`，重连不得重发旧输入、停止、审批、附件或草稿。
- 写操作区分发送前 `not-started` 与已投递但换代后的 `unknown`；operation identity 只从原请求提取一次，旧代成功/失败/关闭回调不能改写后继 attachment。所有 Surface 都不创建、续租、释放或迁移既有 lease。

可重复验收继续使用 C3-W1/W2/W3、C3-A、C3-T：非法和歧义目标不发布工作台或草稿；默认 attach 的业务写 RPC 为零；交互页被 Source 明确拒写后仍可读历史和补帧；重连只接受新 generation；旧 ACK、事件、权限响应和未确认写回执不影响新页。

## C3 定向核验补充合同（2026-12-27）

本节只闭合当前实现中已确认的边界缺口，不增加入口、协议、权限或控制能力：

- 定向 Web/Android Debug 页在发布前必须对 `workspacePath`、`workspaceIdentity?.trim() || workspacePath`、`remoteSessionId` 和 `sessionId` 做逐字目标核验；响应缺少已请求的 identity 或 remoteSessionId、路径不一致、会话 ID 重复或回包夹带未请求会话时整代拒绝。显式目标查询固定使用 `runtimePolicy: "existing-only"`，不得因挂接冷启动会话。
- 根页面解析器只把同源 `/` 视为工作台或 attach 入口；任何非根路径即使没有查询参数也不能回落到 Root。attach 的 `workspace`、`mode` 和 `attach` 仍按既有精确语法校验，非法请求不发布工作台或草稿。
- Terminal attach 固定原始 workspace identity/path/remoteSessionId；客户端不得通过 trim 或存在性判断改写目标。服务端明确返回 `failed` 的输入回执是已知失败，不得被终端重连或命令查询改写成 `unknown`；只有传输结果未知才进入原键查证。

对应验收在 C3-W1/C3-W2/C3-T 中补充：缺失或错位 route 字段、非根无参数 URL、带首尾空白 identity、以及明确 `failed` 回执均不得换目标、创建草稿、重投输入或报告为传输未知。

## C3 原值与入口收口补充合同（2026-12-27）

本节只补齐已确认的适配层缺口，不改变共享协议字段、既有 owner/lease、命令准入或能力集合：

- 根路径解析只有 `params.size === 0` 才能返回完整工作台。`/?foo=bar`、未知 query、重复或混合未知参数均为非法定向入口；任何非法入口都必须阻止 Root、草稿和业务连接，不能借“没有 attach/mode/workspace”分支回落工作台。
- 目标的 canonical workspace key 仍按 `workspaceIdentity?.trim() || workspacePath` 计算，但定向请求与服务回包在适配层必须先做原值核验：显式 `workspaceIdentity` 不能为空、不能带首尾空白，响应不能缺失、改写或以 trim 后相等替代逐字匹配。`workspacePath`、`workspaceIdentity`、`remoteSessionId`、`sessionId` 不得因 schema 解析、route 绑定或重连而被归一化后继续路由。
- Web 的 route 绑定、当前代判定和 `listSessions({ sessionIds: [id], runtimePolicy: "existing-only" })` 回包复核必须共享上述原值拒绝规则；异常只撤销当前代，不创建替代 route，不回退到本地裸路径或另一 identity。
- Android Debug attach 继续只接受根地址中唯一的 `attach=<id>` 查询，正式包继续拒绝独立 attach；未知参数、workspace、mode、fragment、重复键和同源导航剥离 attach 都不得放行或改变只读观察边界。`ACTION_MAIN` 只唤回；Intent 已指定 `data` 时，校验失败不得改用 `EXTRA_TEXT` 选另一个目标。恢复时未知失败状态不得当作活动页；失败页已清空的位置在连续旋转后仍为空，不得从 `entryUrl` 补出重试目标。

验收补充：`/?foo=bar` 不得渲染 Root；请求及回包带首尾空白 identity、缺失 identity、改写 identity 或错误 endpoint 均拒绝整代；有效 attach 仍只使用既有 runtime 与现有 `CommandInbox`，不产生第二状态、队列、租约或成员表。

## C3-A attach 交互与恢复收口（2026-12-27）

- 定向页的全局交互屏障按当前 `WebAttachment` 判定：只有 attachment 存在、attach controller 处于 `ready` 且 attachment signal 未撤销时，才视为当前 attach 可交互；SDK attachment signal 是绑定代，不要求等于页面的 Root connect attempt signal。连接未 ready、已撤销或进入 reload 时，旧 Root、portal 和提交事件必须继续被拦截。
- 普通 Root 仍沿用页面 connect attempt 与当前 attachment signal 的相等性检查；该检查不得挪用到定向 attach，避免把合法 ready attach 误判成旧页面。
- 手动 disconnect 的 offline 回调只能保留手动恢复策略，不能把 `recovery` 改回 automatic；真实连接离线仍可进入 automatic recovery。手动重连不得重发旧输入、审批或 stop。

对应静态证据：`packages/web/src/main.tsx` 的 attach 屏障区分 session attach ready/未撤销与普通 Root signal 检查；`attachController` offline 回调仅在非手动恢复时切换 automatic。

- Terminal 的 `failed` 回执只要以本次 `commandId`（即使缺少 `inputId`）和原 `sessionId` 明确确认，就按已知业务失败封写，不得进入 unknown 或触发原键查证；只有传输结果未知才允许一次查证。
- Desktop renderer 收到远端 service-port 登记后，发送 ready ACK 前必须再次核对当前 session 登记对象、页面未隐藏以及 SDK connection 未进入 `closing`/`closed`；核对失败时撤销本次登记并关闭连接，不发送 ACK。
- 定向 Web RPC 对 session route 的 `workspacePath`、`workspaceIdentity` 和 `remoteSessionId` 必须逐字匹配；路径分隔符、尾斜杠等 alias、缺失 endpoint 和会改变 canonical workspace key 的 metadata identity 都必须拒绝，不得依赖 trim 后相等继续调用。

## C3 S3-4 确定缺口与静态验收证据（2026-12-28）

本节记录本轮先于实现确认的缺口；不增加协议字段、权限查询、租约、队列或第二份投影。

- **C3-W1 原值边界**：`serverRemoteInfoSchema` 与 `zcodeSessionInfoSchema` 会通过 `trim()` 归一化字符串。定向适配层必须在 schema 成功后、目标/会话路由使用前，对响应原对象逐字核对 `serverId`、工作区 `path`/`workspaceIdentity` 以及 session 的 `sessionId`、`workspacePath`、`workspaceIdentity`、`workspaceKey`、`remoteSessionId`；缺失、首尾空白、改写或 alias 整代拒绝。schema 只负责形状，不得成为目标核验。
- **C3-W2 单槽与只读**：attach 页只能由 `createWebSessionAttachController` 持有一条 Surface SDK 槽；普通 Root 的槽不得在 attach 页额外创建。默认 attach 仍是只读，交互请求只经过现有 `sessionAgent` 写门；拒写收窄后保留同一投影读取，旧代回调不得改变后继代的权限或帧。
- **C3-A 恢复**：Android 保存并恢复 `entryUrl`、已核实当前位置及失败/网络提示。失败页位置为空时连续旋转不得从 `entryUrl` 补发请求；非法主文档、同源去掉 `attach`、切换 ID/参数和旧通知不得恢复为工作台或新目标。
- **C3-W2/W3 运行时回调隔离**：定向代理转交 `onAgentRuntimeRestarted`、`onAgentRuntimeLifecycle` 和 `onAgentRuntimeExited` 前，必须同时核对当前 attachment 仍是本代、事件 `workspaceKey` 与已绑定 route 的 workspace key 相等；其他工作区或旧代的生命周期回调不得唤醒、撤销或改写当前 SessionPane。

### C3-A 原生恢复与唤回（2026-12-28）

```text
Activity 重建 → 只验证保存的原入口、当前位置、失败及网络提示 → 原观察目标或失败提示 / 启动页
保活通知、最近任务历史唤回 → 不解析旧 data / 分享文本 → 保留当前 Page，不存在则留在启动页
新显式深链或分享 → 既有白名单 → 新目标或沿用同一 Page
```

- `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY` 标识的 Intent 可能带最初的 `ACTION_VIEW` 和旧链接，不是新选目标。和 `ACTION_MAIN` 一样，无论冷启动、切页、连续旋转或已经关闭都不能凭它创建页面或替换当前页。通知继续只携带唤回动作，无 URI、分享参数或会话状态。
- 保存的是已经过白名单解析的 Web URL，恢复不再把带空白或自定义深链的原值转成新的获准地址；当前位置须按原入口逐字复核。未知网络提示不得默认解除离线或人工复核屏障。位置已清空的失败页继续只恢复提示，不能补出请求。
- C3-A 待验：观察 A 后显式切换到 B，交错系统通知、带 A 的历史 Intent 和连续两次旋转；B 的地址及未确认网络提示不变，旧提示不能解锁。关闭后重复唤回仍无页面。正式包从直接入口、分享、导航和保存状态均拒绝独立观察地址。

### Wave 4 S2-1：拒写后继续观察与原生页面恢复（2026-12-28，待运行）

```text
本代写请求 → Source 明确拒写 → 原 session.readOnly / Terminal writeDenied → 旧回调与后续写被拒
                                        └→ 原订阅历史、补帧继续；换连接只重读原目标
原生入口 → 构建白名单 → Page → 当前位置复核 → WebView
旋转 → 恢复原入口、位置、失败和网络提示 → 先显示失败或网络复核 → 只加载合法位置
```

- **W2**：以持有写权、等待审批的工作台为对照。观察页和交互页看到历史后，观察页键盘、文件拖放及粘贴不得产生业务写；交互页只尝试一次原任务审批，拒写后撤销原弹层，旧按钮、快捷键、拖放均不得再写。工作台随后放行的新片段须出现在两个只读页。逐条检查发出的 RPC，未知业务方法、带 `retryInitialization` 的订阅均算越界。只读错误面板只可重取快照，不重启工作区。终端原请求对应的明确 `readonly` / `ownerUnavailable` 拒绝只封写，继续读历史和事件，不查账、不重投、不因重连升级。
- **C3-A**：正式包不接受独立根页或挂接（扫码、粘贴、历史、VIEW、分享、导航、保存入口或位置），受阻的挂接不得转交外部浏览器。返回上一项前复核实际历史地址；通知和系统历史只唤回。连续重建时失败页不创建 WebView，离线或待复核的恢复页不提前加载；显式重试只用最后合法位置。用旧 WebView 主文档、历史、进度及失败回调交错重试、重建、关闭，验证不得改变后继页。正式包仍需独立设备验收。

### 本轮静态交互验收证据（待运行）

1. `packages/web/src/platform/webAttachment.ts` 先用 `zcodeSessionInfoSchema` 做形状校验，再逐一比较未被 schema 改写的原始 `row` 的 `sessionId`、`workspacePath`、`workspaceIdentity`、`workspaceKey`、`remoteSessionId`；`packages/web/src/session-attach/controller.ts` 与 `packages/web/src/main.tsx` 对 `/api/server-info` 使用同一原值核验，不以 trim 后值继续挂接。
2. `packages/web/src/main.tsx` 的 attach 路径只创建 attach controller 的 Surface 槽；旧 generation 的 frame、ACK、退订和拒写仍由既有 SDK/SessionDataLayer 代际门控，不在 Web 增加补帧表或命令队列。
3. `packages/android/app/src/androidTest/java/com/example/zcode_mobile/ExampleInstrumentedTest.kt` 覆盖失败页空位置连续恢复、Debug attach 只读入口与通知/Intent 不换目标；实际 C3-W1/W2/W3/C3-A 仍需设备、WebView 和 Source 运行验收，当前不宣称通过。
4. `packages/web/src/platform/webAttachmentSession.ts` 对定向 session 的 runtime lifecycle/restarted/exited 回调同时核对当前代和 route workspace key；其他工作区或已撤销 attachment 的全局回调不会交给当前页面。
