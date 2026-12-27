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

- `workspaceIdentity` 必须是稳定 Source identity；实际文件操作继续使用 `workspacePath`。同一路径在不同 Source 上必须生成不同 workspace key；不同 Profile 到同一 Source 不得生成第二个 Source owner。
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

## 7. 禁止事项

- 禁止按 SSH/WSL/Docker target path 伪造跨设备唯一身份。
- 禁止新增 Desktop Remote Host、第二套远端 session/task owner、Main 侧远端业务状态或按路径的隐式 fallback。
- 禁止用 timeout 掩盖未收口的同步/权限问题，禁止从旧草稿重建命令，禁止重连时重放未确认的外部副作用。
- 禁止在 shared 协议、Host `index.ts` 或 External API 中复制本契约的内部 reconnect 状态；跨边界只传既有 strict descriptor/event。
