# 远端 Source Authority 与断线重连契约

> 状态：执行中（2026-12-26）。本契约补充 `docs/specs/desktop-agent-evolution.md` §4.1，约束 SSH、WSL、Docker 的 Window Host 远端主链；不创建 Desktop Remote Host，也不改变 External API 契约。

## 1. 产品边界与唯一所有者

- SSH、WSL、Docker 的远端执行环境都是独立 Source Server authority。`sourceServerId` 是远端安装与租户数据环境的稳定身份；连接方式、地址、容器名和当前 transport 不是身份。
- 一个 Window Host 内，每个 Source 只有一个物理连接 owner。多个 Profile 只能 join 该 owner；握手前的 transport key 仅是 provisional lookup key，握手取得 `sourceServerId` 后必须收敛到 Source owner。
- `SourceServerConnectionManager` 只拥有物理 transport、Source online/recovery 状态、重连退避和设备级权限准入；`WindowRemoteConnectionRegistry` 只拥有 logical session、`remoteSessionId`、workspace bind、generation、scoped services 和 attachment 换代。两者不复制任务、会话或队列事实。
- Source Server Core 持有远端 workspace、session、task、审批和配置事实。Window Host 只持有连接句柄，不把远端 workspace 伪装成本机 workspace，也不因断线回落本地。
- `/ws/host` 仍只允许受信 Desktop Host（ingress token + 一次性 host capability）；`/ws` 仍是 replayable/terminal client 边界。重连不能提升 client mode、role、workspace 权限或绕过租户/成员准入；每个新 physical generation 都必须重新完成同样的认证、capability 和 workspace admission。

## 2. 身份、路由与租户权限

```text
transport target (SSH | WSL | Docker)
  -> provisional route key
  -> Source handshake + membership admission
  -> sourceServerId owner
  -> workspaceKey = workspaceIdentity?.trim() || workspacePath
  -> remoteSessionId + generation scoped attachment
```

- `sourceServerId` 标识经认证的 Source，不是单个工作区的 `workspaceIdentity`。[Window Registry](../../packages/desktop/src/host/windowRemoteConnectionRegistry.ts)通过 `buildServerRemoteWorkspaceIdentity` 将 Source 与工作区路径绑定为稳定身份，原路由身份另存为 `routeWorkspaceIdentity`。同源不同目录、异源同路径都不能共用工作区键；文件操作仍使用 `workspacePath`。不同 Profile 到同一 Source 不得生成第二个物理 owner。开流与换代校验见 [Source 传输边界](./source-authority-reconnect.md)。
- `remoteSessionId` 只是当前 Window Host 内的路由句柄，不能替代 `sourceServerId` 或持久 workspace identity；重连可换代 `remoteSessionId`，不得改变 Source authority。
- 每次 join、bind、reconnect replacement 和 file transfer 都要校验当前 Source owner、workspace scope、remote session、generation 及 attachment role。旧 scope、旧 role、已撤销 member 或已关闭 transport 一律 fail-closed。
- 连接成员关系和租户权限由现有 admission/Source 权限服务裁决。重连只重建同一已授权意图；不得从旧连接缓存的路径、profile 或凭据推断新授权，也不得用同路径的本机或其他 Source 代替。

## 3. 断线与重连事件顺序

```text
physical close
  -> Manager CAS 摘除旧 Source connection
  -> Registry 标记已有 logical session offline / close scoped services
  -> retry 2s / 4s / 8s 或离线探测
  -> 新 transport 完成认证、membership、handshake
  -> Manager 发布唯一 reconnect handle
  -> Registry 以 entry + transitionEpoch + remoteSessionId CAS 做 workspace replacement
  -> Controller/attachment 提交新 generation
  -> 释放旧 scoped port、旧 session 和旧 transport
```

- 断线期间只保留最后可信投影；任何远端写、文件 IO、审批或命令都拒绝，不等待超时、不借用本机、不隐式接管。
- Manager 的 `onDidReconnect` 是唯一的“同一 Source 再次 online”事实源。首次 online、同一在线 owner 的 sibling join 和已经存在的 Source reuse 不触发 reconnect。
- 同一 entry 的 logical replacement 必须串行；replacement 在途时后续 reconnect 不能丢失，必须合并为 pending request，并在当前 flight 结束后按最新 owner/epoch 串行补跑。不能并发两个 replacement，也不能让旧 flight 覆盖新 generation。
- reconnect、close、dispose、manual connect、bind 和 release 的异步回调都必须做 owner/epoch/session/generation CAS。迟到 close 不能拆新 owner；迟到 success 不能发布 online；迟到 replacement 不能恢复已 detach 的 session。terminal/disconnected 的旧 Source owner 仍有 logical session 时，新的同 Source handshake 必须接管该 canonical entry，保留离线 session 作为 replacement 上一代；只有接管提交后才能释放旧 wrapper，不能因 provisional entry 抢占 connection key 就删除待换代 session。
- 物理 Source 已恢复但某一 workspace replacement 失败时，只重试该 workspace；已提交 sibling 不回滚。恢复预算耗尽只把未提交 workspace 收口为 offline/terminal，不污染仍 online 的 Source。

## 4. 释放与幂等

- 关闭 tab、Renderer 刷新、窗口关闭或 attachment 断开只释放相应观察者和 logical session；不停止 Source daemon、不删除远端任务，不创建或销毁 Desktop Remote Host。
- 最后一个 logical session 释放时，Manager 持有的物理 Source connection 仍由 Source 生命周期 owner 决定；只有显式 disconnect、Host shutdown 或明确的 transport owner 替代才关闭物理连接。WSL 的 idle TTL 只能在无 workspace owner、无运行任务且没有 recovery owner 时生效。
- 释放、取消和重试必须幂等。任何尚未提交的 workspace bind/replacement 在 owner 消失后都要取消并拒绝 waiter；不能凭旧快照复活 session，也不能让 abort 仅停止 transport 而遗留 pending Promise。

## 5. 验收场景（源码合同，非运行记录）

1. SSH、WSL、Docker 各自连接同一路径：Source、workspace key、services 和任务事实互不串线。
2. 两个不同 Profile 指向同一 Source：只有一个物理 owner；连接与 workspace join 只返回唯一 logical owner。
3. 物理断线后旧 scoped RPC 全部 fail-closed；新握手完成后只发布一个新 `remoteSessionId/generation`，旧端口和旧 services 不能写入新视图。
4. replacement 等待期间再次收到 reconnect：事件被保留并在当前 flight 收口后串行补跑；terminal close 或 explicit detach 会清除 pending reconnect。
5. A workspace 已提交换代、B workspace 准备失败：A 保持新 generation，B 仍 offline 并可独立重试。
6. 迟到的旧 close、旧 bind、旧 attachment ready、旧文件传输和旧 provisioning 调用均不能影响后继 Source owner。
7. `/ws/host` 与 `/ws` 的角色、租户/成员准入、workspace scope 和权限拒绝语义在重连前后保持一致；断线恢复不扩权。

## 6. 连续失联与交接细则（D21）

```text
SSH backend disconnect / WSL、Docker proxy 退出 → 关闭该代 Duplex → Manager 原有 close / retry
  → Registry 保留 A 离线 scope → 准备 B（可撤销）→ Controller canCommit → 原子 A→B
  → Main 以 Host 实例 + B 路由投递 → Renderer ACK B → 发布 A→B
                                     └─ ACK 前再断线 → C 就绪时发布 A→C
```

- Adapter 只拥有 target 对象对应的 backend 和通道；失败的创建不可缓存，取消、失联、迟到通道与旧文件能力只作用于原 backend。不能由旧能力开新连接，不能因某个 HTTP/WS 通道正常关闭而主动重启 daemon。proxy 的 stderr 不进协议且必须持续消费。
- Registry 交接前查询和 detach 仍以 A 为准，B 不可路由；失联、释放或换代立即撤销在途准备与提交资格。旧 IO 即便迟到也不能提交。只有 Manager 重新发布同一 Source 才能恢复；若错过 close 但 services 实例已换，先失效旧 scope。最后一个失败项被移除后结束本轮等待，不让同 Source 其它 join 悬空。已知 Source 或稳定 workspace 身份冲突时拒绝，不能按线路改写为另一台设备。
- Main 只记录路由和最后向桌面交付的 id，不记录业务状态。换代必须匹配原 Host、Source、workspace 和递增 generation；旧 Host 退出、旧端口拒绝、重复换代消息和迟到 bind ACK 不能撤销新路由或新 Provisioning 登记。bind 使用严格协议的 `routeWorkspaceIdentity` 传递旧线路提示。桌面仍为 continuous，手机只使用 replayable，不因换代创建桌面页签。
- **零窗回收只摘观察端口，不结束共享执行**：窗口关闭时 Main 仅 retire 当前窗口 route、detach renderer/Host attachment 并拒绝该窗口的待处理请求；不得向 Host 发送 `DisposeRemoteWorkspaceSession`，不得调用 Source manager 的 `disconnect`/`stop`，也不得因零个 renderer port 释放远端 task/session。保活 Host 被新窗口接管时，必须以当前 Host、Source、workspace 和 generation 重新 attach，并在当前 attachment ACK 后才发布可用；旧窗口的释放、旧 ACK 和旧 session id 均不可复活或拆除新代。
- 验收（待运行）：三种 transport 分别中断并恢复，SSH 仅断底层、proxy 大量 stderr 或异常退出；同一 target 首次创建失败后重试、取消后旧通道迟到；A→B 准备期间关闭 A 或再次失联，B 的 Controller 迟到；B 已提交但 ACK 前连续换至 C、旧窗口 Host 迟退、同代 reload、同路径不同 Source 和 sibling 部分失败；零窗关闭后重开窗口只回收旧 renderer port，不停止共享远端执行，重新 attachment 必须在 generation/ACK 确认后生效。核对旧 scope 不可写、仅最新路由 ready、旧资源只释放一次、原任务不被停止或重发。

## 6.1 D21 实现锁定（先于源码）

本切片只在既有 Host、既有 strict descriptor/event 和现有 Source Server 协议上收口，不新增 Host、不增加协议字段。源码必须满足以下不可变条件：

- **Source 代际唯一性**：`SourceServerConnectionManager` 以 `sourceServerId` 作为在线物理 owner；每次发布、失效、重连和释放都带当前 owner 对象/epoch 校验。`WindowRemoteConnectionRegistry` 以 entry 的 `transitionEpoch`、handle services、logical session id 和 generation 作为交接 CAS；任何 await 后的旧回调只能丢弃或释放自己创建的资源。
- **重连串行化**：同一 Source/entry 只允许一个 replacement flight；flight 期间到达的 reconnect 只保留最新有效请求，当前 flight 结束后串行补跑。close、terminal、explicit detach 和 dispose 会清除 pending reconnect、retry timer 与 recovery waiter。
- **物理/逻辑分层释放**：Registry 只释放旧 wrapper、订阅、scoped port 和未提交 workspace preparation，不调用 Source manager 的物理 disconnect；Manager/Adapter 只在恢复意图、显式断开、Host dispose 或 owner 被替代时释放 SSH/WSL/Docker backend。失败、取消和迟到 transport 都必须最终 settle，不能留下未处理 Promise、stderr 背压或可复用的 rejected backend。
- **来源与 workspace 不串线**：provisional route 只有在 handshake 取得 `sourceServerId` 后才能归并；同路径不同 Source 始终使用不同 stable workspace identity。旧 source/session/file-transfer/attachment scope 在新代 ready 前 fail-closed，旧 close 不得拆新 owner。

事件顺序固定为：`physical close → 摘除旧 owner → 保留 logical offline scope → 新代认证/准入/handshake → 发布唯一 owner → logical replacement CAS → attachment commit → 释放旧 wrapper/transport`。源码实现不以 timeout 伪造恢复成功，不回退本机，也不重放未确认副作用。

## 6.2 D21 交错验收（待运行，三种 transport 同一规则）

```text
Manager 登记 flight → 认证/握手 → 绑定已知 Source → 落盘/准入 → 校验 owner → online
  └─ 取消、失联或旧 retry 迟返 → 只结算原 flight，不改新 owner、timer 或同环境 backend
Registry 保留 A → B 准备中断线 → C 在旧 flight 收尾前到达 → 只补挂 C；若 C 也关闭则继续离线
Main 按 child + 请求/route + descriptor 收回执 → 当前 attachment ACK → 交付；摘窗只撤观察者
```

1. 在 open 前、HTTP 响应中途、目录落盘或同 Profile join 时取消/断开，再立刻重试；原等待必须拒绝，迟到成功只释放原资源。手动线路先恢复后，旧 retry/probe 的成功、嵌套不可重试错误和定时回调均不能改写新在线状态。旧文件操作迟返不能交付新代。
2. 同 Source 两条线路交错接管，旧 logical flight 未结束时连续 close/reconnect/close，再次成功后只发布最新 generation；取消最后一个首连 waiter 后立即新连不复用被取消的 flight。不同目录失败分别保留自身原因，已恢复 sibling 不重复换代。稳定身份冲突在目录 IO 前拒绝。
3. 同一窗口替换 Host 后送达旧 Host 的成功、失败、bind ACK、日志、退出及 Provisioning 回执，新请求不得被消费。关闭窗口后再到的成功或重连不发 logical dispose；显式关闭和窗口摘除分开验收。WSL 解析、端口 ACK 或首次同步中途撤销，原调用及时拒绝。重载不能绕过首次同步，旧代端口不能满足新 bind。失败保留原公开错误码及 `retryable: false`，不得被清理异常或通用取消覆盖。

4. 复用边界：Adapter 以 target 对象持有 backend lease，不以环境键共享认证或阻止其他对象的回收。竞争失败或取消只释放无人持有的原对象。重用 Renderer requestId 时旧成功/旧失败不得命中新一轮请求；同 id 的手动 bind 也不能沿用上一代已 ACK 的端口。显式关闭 A 与已提交的 A→B 交错时只沿本次同 Source、同 workspace 的交接释放 B，不能追到其他同路径会话。
5. 三类线路均覆盖 `未知 Source 首连 A → 同 Source B 上线 → B 断开或显式撤销 → A 才返回握手`。Manager 用接入时序与该 Source 的失效边界核对，A 不能落盘、提交成员或重新发布；其它 Source 不受影响。已知 Source 的旧 retry 在新代上线后不得覆盖状态。并发请求撤销一个不取消其余等待者，撤销最后一个不再等待旧 IO；HTTP 半包、WS 尚未 open 和目录等待期间均要回收本次通道，不撤销共享 backend。
6. `Main 撤销 Renderer 请求 → 当场拒绝该 waiter → 仅 connecting 阶段向原 child 发送该次 Host 请求号`。解析迟返不投递，首次同步或端口 ACK 迟返不把已撤销的观察者标为成功；仍有 join 时保留其交付。旧窗口路由不得借新 Host 建立手机端口。Registry 交接收尾期间同一 Source 又手动上线，仍由原 entry 串行换代；多个目录失败须分别保留错误码与可重试性。

7. 启动恢复的后续候选在等待首项或 Docker/全局并发槽时，显式断开已知 Source 或移除 Profile 后再放行：仅对应候选失去准入资格，不能再 probe 或重开物理连接；用户之后新发起的连接不受影响。

## 6.3 C9：旧 scope 与多端恢复（2026-12-27）

```text
物理代 A 退出 → Manager 摘 A 并撤销 A 的文件 IO（backend 可保留给恢复）
  → Registry 撤销旧 scope → 同 Source 重新准入 → 按目录提交 B/session + generation
    → Main 核对 child、窗口、Source、目录、代号 → 登记一次 Provisioning
      ├─ 桌面：同代共用一次端口交付 → 登记 services → ACK → 交付导航或换代事件
      └─ 手机：按当前 descriptor 独立取 replayable 端口，不等待或代答桌面 ACK
```

- 显式 `remoteSessionId` 是调用约束，不是偏好。即使 identity 已指向 B，A 的查询也不能改投 B 或穿透到无 session 的物理列表查询。只有未指定 session 的查询可按身份解析当前 owner。工作树 cwd 不参与推导归属。
- 端口请求必须携带已知的 `sourceServerId`；Host 在等待前后核对 session、Source、准备对象、generation 和物理服务。内部按已登记 session 取服务的调用不扩充协议。Main 以 descriptor 与 attachmentId 对应代号，Renderer 以本次登记对象校验异步结果；不向 strict payload 或事件补字段。
- 验收（待运行）：SSH、WSL、Docker 分别只断 WS、保留 backend，已交付命令和在途上传必须失败，迟到流只销毁一次，新代仍可传输。A→B 后用 A 与当前 identity、B 与异源 identity 分别访问，均拒绝；原 B 仍可用。相同线路的异源项目不共享恢复凭据。撤销、重新绑定或再次掉线穿插在准备、同步、ACK 和 UI 持久化时，旧回调不得覆盖新代或唤醒已关闭视图。

## 6.4 Renderer 服务准入、手动重连与历史交错（2026-12-27）

```text
调用 scope → 同一 Registry 快照核对 identity、显式 session、Source 与 attachment → ready 或断连代理
手动选择 → 原条目与 requestId → 读本条目的历史/Profile → connect（原 workspaceIdentity）
  → SSH Host ready → 仅同 Source、同 SSH 线路的离线成员各自核对实际线路 → 各自 bind
  → 原请求、Host 回执和当前 owner 校验 → 回填 tab → 以最新集合提交本条历史 → 清理失去引用的自有项
```

- Registry 仍是 attachment 唯一所有者。指定 A 而身份当前归 B 时，即使 A 仍登记，也不返回 B 或本机服务；Hook 为 `remote-waiting`、`rpcReady=false`，无可调用的 attachment。只有查询当前 owner 的纯读可明确省去 session，仍须有身份，不能查路径索引。真实本机、工作树 cwd 与无 workspace 的独立设置代理保留各自作用域。
- SSH 共享资格取自条目已有的稳定 Source 身份，不由路径、线路、显示名或 Profile 反推。收集候选、Host ready 放行（含目录不可用/无响应）与消费授权时分别校验；异源、来源不明及实际线路不符的成员不使用发起方授权。未知来源仅以自身快照重连，不将授权传出。Profile 只取精确项目历史、同 Source 的有效原绑定；connect 和 bind 用现有身份字段，已知 Source 不接受异源回执。WSL、Docker 与直连 Server 不加入 SSH 组，旧线路允许 Host 确认后原地升为稳定身份。
- Renderer 历史投影仍由 `useRemoteWorkspaceHistory` 独占。异步保存后重验请求、原条目与目标身份；已有更新、移除、换代或取消时放弃旧提交，其他条目变化时在最新集合上合并，保留去重、容量、旧线路换键和凭据所有权规则。活动选择仍由现有设置服务按序写入，不在旧回执后回灌快照。桌面 continuous 与手机 replayable 都不重播历史副作用。

可重复验收（仅使用隔离的内存 Registry、合成历史与可暂停的服务替身，不接真实设备）：

1. 在相同 identity 上依次登记 A、B，将路径索引指向 B；分别保留/注销 A，传 A 的 resolver 和 Hook 均拒绝，显式 B 与省略 ID 的身份纯读仅在 B 在线时成功。再加同路径本机、WSL 和 Docker，验证无串线或裸路径猜连。
2. 给同一 SSH 线路准备 Source X 的两个离线项目、Y 的一个项目和两个无来源项目。选择 X，并在 Host ready 前混入 Y、替换 Profile 或切换线路；正常 ready 与两种目录错误均只允许同源同线路复用。分别选择无来源项、WSL、Docker，只调用本项；模拟返回异源 bind，不写入该来源的 tab 或历史，回收本次临时连接。
3. 暂停 X 的异步保存，先提交 Y、移除另一项再释放 X，Y 保持最新且移除项不复活。重复时改为撤销 X、同键新请求/换代或删除 X，旧回执不能覆盖或激活；仍被引用的自有项与 Profile 项不得删除。

## 6.5 C9：同一 backend 上的握手换代与恢复等级（2026-12-27）

`sourceServerId` 只取已认证的 `server-info.serverId`，由 Manager 经目录和成员准入后发布。Adapter 不从 target、路径、端口、token 或进程号推断 Source；它只管理 target 对象对应的 backend lease 和该 lease 上的开流资格。Registry 独占 `remoteSessionId`、稳定 `workspaceIdentity` 和逻辑 `generation`。Source Core/CLI 独占会话事实，写权仍走[原连接写门](source-session-write-ownership.md)。以下等级是验收观察点，不是新状态表或协议字段。

```text
Manager 发现 A 失联 → 摘在线 owner、撤销 A.transfers → Registry 封旧 scope
  → 同 target 可复用 backend；ensureDaemon(B) 撤销 A 尚未交付的开流资格
  → 新 ingress → server-info + 一次性 capability + WS → Manager 核实原 Source 并发布
  → Registry 按 workspace 单独提交新 session/generation → 各端重新挂接 → 读权威事实
```

| 恢复等级 | 准入与可见结果 | 不允许的推断 |
| --- | --- | --- |
| R0 失联或拒绝 | 最后可信投影只读；短暂失联按 2/4/8 秒重试，耗尽后 offline、每 2 分钟静默探测。显式断开停止恢复；身份变更、需用户操作或 `retryable: false` 停止自动重试。 | 旧 scope 不能发 RPC、文件 IO 或审批；不能把未知结果当作未执行。 |
| R1 物理恢复 | 同一 `sourceServerId` 再次认证、准入并由 Manager 发布新的 services。 | backend 可用、通道可开、Profile 同名或 Manager online 都不代表某个工作区恢复。 |
| R2 工作区挂回 | Registry 复核原 entry、epoch、物理 services 和上代 session；同一稳定身份逐项换至新 `remoteSessionId`、`generation + 1`。旧代或未提交项一律拒绝，失败项独立重试。 | 旧请求不可改投新代；同路径的其它 Source、其它 workspace、旧 ACK 均不能代答。 |
| R3 端侧会话可用 | 桌面以本代 attachment ACK 恢复 continuous；手机独立用新 bridge 与 replayable 订阅，按已应用水位补缺口或取快照。重新读取任务、会话和待确认项，写仍须当前授权。 | 端之间不相互代签，不自动接管、启动执行或重放输入、审批、文件写。结果未知只按原键对账。 |

**传输边界**

- 一个 `ensureDaemon` 尝试可为同次握手多次开 HTTP/WS 通道。新尝试在读取凭据前撤销旧尝试，原尝试取消也撤销其 ingress；即使复用同一 lease、相同端口和 token，旧对象、复制品和迟到开流结果都不能交付。换代或对象归属不符的开流请求返回 `remote-connection-canceled`、`retryable: false`，拒绝的是旧请求，不是新代。撤销只回收未交付通道，已交付连接仍归 Manager，正常 HTTP 关闭不改变 Source 状态。远端 CLI 的公开错误码和显式 `retryable` 原样保留。
- 文件能力固定在 Manager 签发时的在线代信号和原 backend lease；单个上传再叠加本次调用信号。异步解析目标、打开命令或 SFTP 后，必须在实际写入前再验证，撤销后不新建写流、不切到备用上传、不继续转发进度；已发出的远端操作不承诺回滚，迟到流只回收一次。单项取消不能影响同代其它调用或后继 owner。

**C9-T2 Desktop 交付点（2026-12-28，待验）**

```text
SSH / WSL / Docker → Adapter 原 ingress + 在线代 → Manager 原物理 owner → 调用方
  开流迟到 / 握手失败 / 取消 → 只回收本次尚未交付且未销毁的 Duplex
  上传完成 → 再验本次上传信号 + 原在线对象 → 才可交付成功
```

- 同一握手的取消、Agent 销毁与握手拒绝可以重叠。Manager 先摘除本次待回收引用；若通道已销毁，不再调用其 `destroy()`。已交给连接的通道由连接释放，不留给下一次握手。
- Adapter 已完成最后一次上传检查、Manager 尚未交付时取消单项，原等待者仍需拒绝；不重复上传、不回滚已经写出的字节，不影响同代其它操作。原代已断时，旧命令的关闭通知仍由 Adapter 原有命令生命周期唯一结算。

**交错验收（待运行）**

1. `C9-T1`：同一 target 保留 backend，扣住 A 的 token 读取、SSH 转发或 proxy 开流，启动 B 后释放 A。A 拒绝且迟到流释放；原 ingress 无法再开流，B 可连续完成 info、capability、WS。另测仅取消 A 后换新调用信号重用旧 ingress，仍拒绝；不同 target 不连坐。
2. `C9-T2`：三种线路分别在目录解析、开流和首块上传后切断 WS；SSH 另扣住 SFTP 回调并触发迟到失败。A 不再送字节、进度或成功，不改写下一代的 fallback 选择；旧命令等待者收到一次失败。单独取消一个上传，同行正常；同 Source 重连后新上传可用。
3. `C9-T3`：daemon 返回非零退出、结构化公开错误码及 `retryable: false`，stderr 混入 warning，核对 Manager 停止自动恢复；普通可重试断线仍按预算恢复。分别延迟桌面 ACK、手机补帧和一个工作区的准备，核对 R1/R2/R3 不互相冒充，原命令投递次数不增加。

## 7. 禁止事项

- 禁止按 SSH/WSL/Docker target path 伪造跨设备唯一身份。
- 禁止新增 Desktop Remote Host、第二套远端 session/task owner、Main 侧远端业务状态或按路径的隐式 fallback。
- 禁止用 timeout 掩盖未收口的同步/权限问题，禁止从旧草稿重建命令，禁止重连时重放未确认的外部副作用。
- 禁止在 shared 协议、Host `index.ts` 或 External API 中复制本契约的内部 reconnect 状态；跨边界只传既有 strict descriptor/event。
