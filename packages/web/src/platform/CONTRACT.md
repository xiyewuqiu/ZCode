# Web 平台适配

`createWebPlatform` 是独立 Web 的 IPlatformService 实现。平台代理仍只路由原有获准操作；文件保存始终发生在当前浏览器，不把远端文件路径传给桌面下载器。

- `saveFile` 接收原始 ArrayBuffer 或 URL 读取结果，最多 50 MiB，允许空文件。
- URL 内容按流读取并检查实际字节数；异常停止读取。只接受 HTTP、HTTPS、data、blob 来源。缺少 `content-length` 时继续按实际流读取；存在该响应头但不是非负十进制整数时拒绝下载，不能让 `NaN` 绕过预检。
- 下载文件名清理路径和非法字符；触发后移除临时链接并回收 Blob URL。
- success 只表示交付给浏览器下载，不能视为用户已确认或文件已落盘。取消下载无法被页面可靠观察。
- `createWebPlatform` 不持有工作区、任务、session 或 stream 状态。

## 浏览器会话挂接与恢复

依据[桌面 Agent 平台演进 §4.1](../../../../docs/specs/desktop-agent-evolution.md#41-中央执行与多端接入的验收合同目标非验证记录)及[常驻会话挂接 §13](../../../../docs/specs/session-resident-attach.md#13-执行端空闲交接与后台保活覆盖-10-12-的旧判据)。独立 Web 的宽窄屏共用 `main.tsx` 与 `Root`；Android WebView 只加载页面，不是另一个会话客户端。已退役的远控 relay 和 `?remote=` 不能改走本机 `/ws`。

```text
页面尝试（AbortSignal）→ 同源 server-info → SDK /ws 物理代 → Host hello 校验 → 共享 clientHello
  → 核对 Source / 当前代 ready 与 capabilities → 发布 base 和显式 identity 路由 → Root
  → 原 SessionDataLayer / ConversationProjectionStore → subscribe → ACK 激活 → snapshot / resume
SDK closed / 离线 / pagehide → 先撤销本代 RPC、帧和交互 → 只摘除本代注册，不停任务
用户重连 / online / BFCache 返回 → 同目标新连接 → 共享数据层重新订阅，gap 时 same-sub resync
```

- `prepareWebAttachment` 不发布服务。`/ws` 是 terminal-client；在共享握手回送 clientHello 前排除 desktop/continuous、空连接号、沿用上一物理连接号及主体变化。不得暴露桌面专属的 `getSessionAccess`、`takeoverSessionOwnership`，不拿 ready、重连或投递模式推导 owner。Web 会话的可写性仍由共享投影与 Host/CLI 准入决定。
- 声明 virtualProjects 且有实际目录时，通过同一 socket 的 Source 工作区解析比对 serverId，不能仅信先前的 HTTP 响应。无声明目录的项目选择页不虚构 cwd。重连固定首次目标、已认证主体和逻辑 endpoint，不复用旧物理代理；不按连接号重新挂载 Root 或清空会话选择。
- `bindWebAttachment` 同步发布。SDK 代、可信 connectionId、逻辑 remoteSessionId 互不替代。SDK 先报错但尚未收到原生 close 时也立即封写；清理先按 accessor 核对归属，发布中断也撤回部分绑定。取消后仅用户显式重试，页面最终离开时释放页面监听器。
- 除无 workspace 的握手与全局事件外，所有 V4 workspace-target RPC、订阅、帧监听和退订都先核对本代 identity/path/remoteSessionId，再交给同一代理；迟到结果和事件只允许回到原代，不能借新注册表或新订阅继续写入。

- `/api/server-info` 必须给出完整目标才可发起同源连接。只有匿名描述时提示认证，不复用页面 URL 中的令牌、不降级到默认工作区；完整响应中的 `authRequired` 是服务策略，不是认证失败的证据。
- 入口只拥有连接尝试和已确认的服务目标。服务端决定连接身份与交付模式；拒绝错误的模式、失效连接及换机回包。按 `workspaceIdentity?.trim() || workspacePath` 隔离，真实路径单独保留；显式远端身份通过现有注册表绑定到对应 `remoteSessionId`，不借同路径本机。服务目标隔离草稿命名空间。
- 同一响应的工作区键必须唯一，冲突时拒绝整次挂接，不能用后一个绑定覆盖前一个。显式 Source 身份必须与目标设备一致，身份中的项目目录不替换实际 cwd。重连只比较目标与线路集合，排序变化不切换首个工作区，也不重建逻辑端点。
- 会话、侧栏索引、用户主动重启及延后审批须沿同一绑定。只有显式身份可补齐本代已登记的逻辑端点；有冲突的端点或仅声明为远端的裸路径不能发起请求。未声明远端的目录和显式本地目录仍按本地路径访问。
- 会话、侧栏索引、工作区配置三类订阅仅在发出前核对当前代理。ACK 原样交给共享 transport 做激活或回收，不能在 Web 先丢掉迟到的 subscriptionId。注册表已换绑但原连接仍存活时，退订只校验原连接固定的身份、路径和端点，不再要求它仍是当前注册；原连接撤销后不向后继转发。索引补查（`reconcileSessionsIndexV4`）与补帧一样，发送前和成功返回时均需核对当前代理。
- 同代单飞，物理连接失效后旧响应、事件、审批和关闭回调不得写入新代。离线保留原页面并明确禁止交互，包括弹层；只读、重放缺口与权限是否可答沿用共享会话投影与服务裁决，不向浏览器提供桌面写接管能力。重连不自动重发命令、审批、回答或草稿；没有确定回执不视为成功。
- 不复制 session、消息、序号、订阅表或待审批队列。已有一致投影可由共享 transport 按 `logEpoch/seq` 恢复，冷挂接走快照；缺口、重复、过期和分片恢复均由共享层处理，不在 Web 猜测水位或自行合帧。

### Web / Mobile 生产入口（总规格 §4.1.0、远端恢复合同 §2–4）

```text
同源 server-info → 页面唯一 SDK Surface 槽 → Initialize → V4 hello / clientHello
  → 当前 socket 逐项目核实 Source → 同逻辑端点发布新代理 → Root 原选中会话
  → V4 replace transport → 已确认 base 续传 / 无 base 取 snapshot → 当代审批
断线 / BFCache / 冻结 → 封交互、撤销该槽及旧注册 → 前台恢复 / 手动重连
```

- 独立 Source Server 的 `virtualProjects=true` 且只发目录时，目录不是本地授权。先按共享构造器计算候选身份，再用该代 `resolveWorkspace` 核实每个目录；全部一致才登记，稳定 endpoint 让共享 V4 复用水位。显式清单中本地项仍按本地路径，显式 Source 项核对项目根而不替换 worktree cwd。旧端没有 virtualProjects 时不推测 Source 身份。更换目标、认证策略或主体不得复用旧页。
- Web 与移动浏览器共用同源入口和一条握手，移动浏览器、Android 壳只在 `clientHello.clientKind` 区分展示面；不根据 UA 决定权限、交付档或执行归属。没有已验证的 relay 入口时，旧链接仍拒绝，不能转接本机。浏览器冻结即摘观察者；移动页后台返回时只淘汰进入后台时仍在用的物理代，不能关闭后台已换好的新代。取消或明确拒绝后不因可见性变化自动重试。
- 离线起即阻止保留树及 portal 的点击、提交和快捷键；网络恢复不重投。新代理发布不等于会话可写：审批仍由共享 V4 的当前订阅、投影和服务端写权裁决。发送前用 SDK 提取原命令身份；成功回包越过换绑时只用该身份报告 `unknown`，不重新读取可变载荷，不当成未发送。

### 定向会话挂接（C3）

[多端规格与验收 C3-W1–W3](../../../../docs/specs/multi-surface-attach.md) 规定根路径 `?attach=<id>` 默认只读、显式 `mode=interactive` 仅请求原会话交互，普通根路径仍用 Root。多工作区须提供精确的 `workspace` 键。入口参数只收窄目标，不能指定 socket、远端端点或授权。非法定向参数不得回落工作台。

```text
同代 Source 逐项核实 → 选定工作区和 ID 定向 listSessions → 复核摘要 → 仅发布选中线路
  → 共享 V4PaneConversationProvider → SessionPane 原 lease → 观察 / 当前投影允许的交互
  → 明确拒写时立即封业务写并保留观察 → 换代重新核验，不自动升级
```

- 定向页不装配 Root 的自动初始化、已读、预热和全局审批。代理白名单与 `readOnly` 同时生效；其他服务不透传，不能从 RPC 动态属性、订阅重试、设置、任务或附件旁路写入。授权只在现有 Source 写门裁决。验收时必须核对实际 RPC，不以隐藏输入框代替零写证据。

### D22：同目标换代、冷启动与撤销

```text
main 持有 SDK Surface → 首次 connect / 原目标 reconnect → 本代 hello 与 Source 校验
  → bindWebAttachment 发布同一 accessor → 原 Root / V4 注册表按逻辑端点换 transport
  → ACK 激活 → 已应用 base 接续，或完整 snapshot 建立 base → 共享 UI 再判当前权限
SDK closing / 页面挂起 → 立即封住旧交互与回调 → 按引用注销 → 仅保留断线画面
认证失效 / 目标变更 → 卸下旧树，销毁该页连接槽 → 用户刷新后冷启动
```

- 页面入口负责 SDK 代与命令连接错误；平台只使用注入的同一份服务。首次订阅、补帧、快照读取、工作区初始化、生命周期和直接会话操作使用相同线路，绝不额外调用 `resumeSession`、拉取第二份 snapshot 或重发交互。订阅 ACK 不代表已应用首帧。旧代迟到的监听注册返回空句柄，不能让保留树抛错；注销后的退订不改投。已登记目录的路由别名不能开两条本地线路。
- Web 不申请桌面租约、不订阅桌面专属权限副作用，不把拒写翻译为网络故障。只读与审批仍由 `SessionPane` 的原订阅门禁及 Source 准入共同裁决。断网只封交互，明确撤销认证或换主体时不再留屏；切回前台不得自动换主体。移动页入后台时尚在握手的旧连接也受前台换代约束。
- 直连会话写与附件写也必须区分投递阶段。`旧代理 → 发送前失效 → not-started`；`原代理已发送 → 成功回包跨越换绑 → unknown`。两者均使用页面注入的原 SDK generation、`stale_connection` 和 `retryable=false`。无 V4 命令信封时不构造 operation；已有 SDK 拒绝原样上抛。路由复核只消费回执，不触发补发。纯读取和 same-sub gap 修复仍走原读取路径，订阅 ACK 仍由共享 transport 激活或回收。

浏览器 E2E 场景（待运行，不代表已通过）：

- D22-D：宽屏和移动窄屏各开同一 Source，记录 `/ws` 上的握手、订阅及命令次数。扣住 A 首个完整 snapshot，先交付 ACK 与部分帧，断线后重连 B。断言 B 不沿用 A 未应用的 base；再在 B 完整应用后断线，C 只带共享层确认的水位。放行 A 的旧启动读取、事件注册、退订与迟到权限回执，C 不被注销、不重复显示、不追加命令。另一端持写权时人工审批遭拒仍可读，不接管、不重试。
- D22-E：移动页在 A 等待 Initialize 时转后台，回来并同时触发 online，观察只换一代；若后台已有 B 则不再换。分别模拟 401、匿名描述和 hello 主体改变，旧对话及 portal 应卸载，online、pageshow 不能自启，人工刷新仅冷挂接。最后离开页，确认无当前注册、无停止任务和重复退订。
- 迟到的创建回执：A 提交 `createSession` 后把调用方原对象中的 `payload.sessionId` 置空，在 SDK 已核实成功 ACK、页面尚未消费时切至 B。A 只报告原 `commandId`、`sessionId=null` 和 `unknown`，不因再次解析已变载荷丢失身份，B 无补发。

- D22-A：同源宽屏与移动页分别冷开只给目录的 Source；断在 Initialize、第二个项目校验和已订阅三个阶段，重连后交付旧 ACK、关闭和分片。断言只发布校验齐全的新代，首开 snapshot；保有有效 base 的会话按原水位 resume，epoch 改变走 snapshot，重复增量不重复显示。
- D22-B：手机后台期间桌面答复审批；前台返回、online、BFCache 交错，旧页面点击、表单提交、快捷键和迟到命令 ACK 不产生第二次答复。新快照不再展示已答项，仍待答项只能按当代投影人工答复。再测后台已重连和用户已取消，前台事件均不重开连接。
- D22-C：同源第二目录返回其他 Source、认证要求变化或两个目录规范化后撞键时拒绝整代；显式项目根和 worktree 分离时，核实项目身份但命令仍带实际目录。旧链接不能请求本机 `/ws`。

- D22-F：对照 [Android 壳场景 7–8](../../../../docs/mobile-remote-control-android.md)。Android WebView 已按原生策略打开本机调试根地址时，`navigator.onLine=false` 不是回环连接失效的证据，仍只访问原同源地址。让 SDK 真正进入 closing 后再回前台，确认旧视图不再写入，旧监听和退订无副作用；不能因 WebView 标记获取桌面权限或让历史链接进入 `/ws`。

- D22-G：在 A 的直连 `sendPrompt` 和 `attachmentCommitV4` 各发出一次、SDK 已收成功回执但 Web 尚未消费时，把同路径换绑到 B。旧调用只能得到 A 代的 `unknown`，再次调用旧代理只得到 A 代的 `not-started`，两种错误均不可重试且不伪造命令 ID。对照 SDK 明确拒写时保留其原错误。B 完整应用 snapshot 后丢一帧，只观察原订阅 `resync`，不产生任何写请求；A 迟到的补帧不能进入 B。

其他验收场景（待运行）：

- A 仍在等 server-info、open、hello 或 Source 响应时取消；B 同路径重连。再交付 A 的成功、失败和关闭事件，B 的目标、交互和注册不变。B 与 A 的设备或认证主体不一致时拒绝发布，撤下 A，仅保留手动刷新入口。
- A 有权限弹窗和在途命令时断网，旧弹窗、快捷键不得答复；B 收到新投影后再交付 A 的订阅 ACK、分片、命令回执及旧清理，不得更新 B 的内容、权限和路由。网络恢复只订阅读取，不能增加发送次数；重放重复帧不重复应用，丢帧由原订阅修复，水位不连续取快照。
- 同目录本地和远端并存：本地不补 ID，远端索引从监听、订阅、补帧到退订使用原 ID；移除本地声明后裸路径不得借远端。换绑时迟到的订阅 ACK 只允许在原连接回收，旧审批、旧重启请求不改投新连接。
- 断线、离开及 BFCache 往返与重连交叉时同代只发布一次；取消后 online 不得自启。断开最后观察者不停止执行。
