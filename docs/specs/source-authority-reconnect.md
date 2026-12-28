# Source Authority 与断线重连（C9）

> 状态：实现规格（2026-12-27）。本规格只约束既有 Source Server transport seam；不新增 Desktop Remote Host，不复制 Window Host/Registry/Source Core 的业务状态，也不修改 shared/contracts。

## 1. 范围与状态所有者

- Source Core 持有远端 workspace、session、task、审批、配置和写权事实。
- Desktop `SourceServerConnectionManager` 持有物理 Source owner、重连意图和设备级准入；`WindowRemoteConnectionRegistry` 持有 logical session、`remoteSessionId`、workspace bind、attachment 和逻辑 generation。两者不在本 seam 复制。
- `SourceServerTransportAdapter` 只持有 `RemoteTarget` 对象对应的 backend lease、opening、ingress 和 transport lifetime。它不从路径、target、端口、token、hostname 或进程号推导 Source identity。
- 现有 workspace identity service 继续在缺少 trusted Source identity 时拒绝；workspace mapper 继续负责 stable/canonical identity 映射，文件操作仍使用 `workspacePath`。

## 2. Source identity

```text
authenticated server-info.serverId
  -> exact Source identity binding
  -> sourceServerId + physical generation
  -> workspaceIdentity / remoteSessionId / attachment admission
```

- `sourceServerId` 只能来自认证后的 `server-info.serverId`。空 identity、仅空白 identity 或 identity mismatch 一律 fail-closed。
- `RemoteTarget`、连接地址、SSH alias、WSL distro、Docker 容器名、当前端口、ingress token 和 hostname 都不是 Source identity。
- 同一路径在不同 Source 上必须保持不同 stable workspace identity；不能用路径把旧 Source 改投新 Source。
- identity 绑定必须带当前物理 generation。旧 generation 不能借用新 generation 的 channel、file transfer、attachment 或 scope。

## 3. Generation 与 ingress CAS

每个 target 对象的 backend lease 维护单调的 opening generation：

```text
ensureDaemon(A)
  -> generation A + active ingress A
ensureDaemon(B) on same lease
  -> abort opening A
  -> generation B + active ingress B
  -> old ingress A is stale
```

- 新 `ensureDaemon` 在读取凭据、打开 channel 或交付新 ingress 前撤销旧 opening。
- `openChannel` 必须同时满足：ingress 仍归属于当前 target lease、ingress 是 lease 的 active ingress、generation 仍为当前 opening、opening signal 未撤销、可选 Source identity/generation 约束一致。
- Manager 完成认证握手后，必须把 `server-info.serverId` 绑定到本次 ingress，再进入目录/成员提交与 online 发布；绑定失败按 stale/identity mismatch fail-closed，不能发布或改投后继 owner。
- 旧 ingress、旧 binding、旧等待者和迟到 stream 只能拒绝或回收，不能重新打开 channel、投递结果或拆除后继 owner。
- 已交付 channel 不属于某次 opening 的 ACK；它只跟随物理 backend lease lifetime。正常 HTTP/WS close 不主动重启 daemon，物理 disconnect 才撤销 lease owner。
- 同一 target 的后继 lease 与旧 lease 互不共享取消信号；不同 target 更不能连坐。

## 4. 断线、重连与旧 scope

```text
physical disconnect
  -> 摘除旧 lease owner
  -> abort 旧 file transfer / command waiters
  -> old ingress and binding fail-closed
  -> same target may create or reuse backend for recovery
  -> authenticated server-info + capability + WS
  -> bind new Source identity/generation
  -> consumers independently reattach
```

- 物理断线期间只保留最后可信只读投影；旧 RPC、文件 IO、审批和控制命令必须立即失败，不能等待超时、回退本机或按路径查询。
- 旧请求的未知结果不得当成未执行；不得自动重放输入、审批、文件写或外部副作用。
- lease retire 先摘除 owner，再 abort/dispose；迟到 disconnect、backend creation、channel 或 command 回调只能清理自己创建的资源。
- 指定旧 `remoteSessionId` 或旧 generation 的调用不能改投当前 owner。省略 session 的查询也必须已经有可信 Source identity，不能查裸路径索引。

## 5. 多端恢复等级

| 等级 | 准入与可见结果 | 禁止事项 |
| --- | --- | --- |
| R0 | 断线或拒绝；最后可信投影只读，旧 scope/IO/审批 fail-closed。 | 不能把未知结果当成未执行，不能借本机或其它 Source。 |
| R1 | 同一 `sourceServerId` 重新认证、准入并发布新 physical generation。 | backend 可用、端口可开或 Profile 同名不代表 workspace 已恢复。 |
| R2 | 每个 workspace 独立核对 identity、旧 session、attachment 和 generation 后换到新 `remoteSessionId`/generation。 | 旧请求、旧 ACK、同路径异源项目不能代答或改投。 |
| R3 | Desktop 以本代 attachment 恢复 continuous；web/mobile 独立取得 replayable attachment 并按权威水位补帧或取快照。 | 端之间不共享 ACK、不互相代签、不重放副作用。 |

`desktop-continuous` 与 `web-remote-replayable` 是独立 attachment mode。source-server seam 只提供 current-generation admission 校验，不持有 UI、导航、ACK 或 session 业务状态。

## 6. 传输与文件能力

- `createFileTransfer` 只能借用创建它的当前 backend lease，并叠加调用方 signal。lease 撤销后，旧 exec/upload 在每个异步边界失败；进度回调在 settled、aborted 或旧代后停止。
- 取消单个上传不能影响同代其它调用；同一 target 后继 generation 不能复用旧 transfer 的 signal 或 stream。
- proxy stderr 必须持续消费，不能混入协议字节；stdio、WS 和 upload 的迟到流只能销毁一次。
- 公开错误码和显式 `retryable` 原样保留；stale generation、identity mismatch 属于旧请求被拒绝，不得标成成功或可借用后继 owner。

## 7. 验收场景

1. 同一 target 保留 backend，A 的 token/转发/开流被挂起，B 启动后释放 A：A 的 ingress、binding 和迟到 stream 全部拒绝或回收；B 可完成 server-info、capability 和 WS；不同 target 不受影响。
2. SSH、WSL、Docker 分别在目录解析、开流、首块上传后断线：A 不再送字节、进度或成功；旧命令等待者收到一次失败；同 Source 新 generation 可以重新传输。
   - 三种线路各跑三个断点（2026-12-28，待运行）：① 扣住 `printf %s "$HOME"` 的 stdout 尾部，先送 exit 0，不送 EOF；② 扣住 `exec` 的开流返回；③ 上传多块文件，在首次正进度回调内同步断开。SSH 触发底层 disconnect，WSL、Docker 关闭当前 Source WS 使 Manager 撤销在线代；另测仅取消单次调用，不影响同代 sibling。SSH 上传分别覆盖 SFTP 和已降级的 exec 通道。
   - `A 断开 → 原 ingress 或在线代 signal 撤销 → 未交付的开流请求拒绝 / 已交付命令 onClose 非零一次 → B 重新认证 → 放行 A 的返回、尾块、重复 error/close 和成功`。每个场景并挂一个旧命令，核对早订阅和撤销后订阅各只收一次失败；迟到流只回收一次，不把开流拒绝再当成已交付命令失败。记录断开时的写入字节与进度次数，放行后均不增长；A 不再创建目录或写文件，B 独立读取完整 HOME 并上传成功。另在 Adapter 成功与 Manager 交付之间撤销原 ingress，Manager 也不得返回成功。
3. 认证后的 `server-info.serverId` 为空或与已绑定 Source 不同：拒绝当前 ingress，不落盘、不发布、不改投其它 Source。
4. A workspace 已换到 B generation，旧 A session、旧 attachment、旧 ACK、旧 file transfer 和旧 provisioning 回调均不能影响 B。
   - Desktop provisioning：同一 Environment 的 A 同步未结束时用相同登记号替换为 B，重复调用 A 的 `dispose`，再分别放行 A 的成功或失败。旧回调不得摘 B、推进完成代或发布结果；现有 lane 的同一 drain 交给当前登记，只有 B 的实际结果能结算这次同步。若已无登记则停止，不重建登记。当前登记首连失败仍拒绝发布，后续变更失败仍只记结果。
   - 首连与尾随交错：A 正在等待 `environment-online`，同号 B 替换 A 并共享 `initialSync`，再触发 `requestAll` 或 `retry`。无论 A 迟到成功还是失败，B 必须先接管未完成的首连代；B 首连失败时两者的 `initialSync` 都拒绝，不得放行桌面 attachment。B 首连成功后才按最新尾随代执行普通同步，尾随失败只记结果；显式 `retry` 在首连失败后仍可独立执行其已请求的代，不把原失败改为成功。
   - 重入与换代（2026-12-28，待运行）：`A.execute 同步重入登记 B / 请求变更 → A 晚到成功或失败 → 原 drain 只选当前登记 → B 首连 → 最新尾随`，最大并发执行数为一。另在 A 的普通同步中撤掉最后登记，换新会话号登记 B，随即触发变更或重试；B 先执行本次重新上线代，不能沿用 A 的触发类型。首连拒绝只交给等待发布的 `initialSync`，只发通知的 `requestAll` 不产生未处理拒绝；A 的重试不为不同 Source 的 B 再起同步。完成回调与下一次请求在同轮微任务交错时，新触发不得因复用已结束的 drain 而丢失。
5. Desktop ACK 延迟、手机 replayable 补帧延迟和某一个 workspace 准备失败互不冒充；成功 sibling 不回滚，失败项独立重试。
   - C9-5 交错（2026-12-28，待验）：记录 A 的实际桌面 attachment，在持有 B 的真实 ready ACK 时把 A 的 attachmentId 配上 B 的 sessionId 送给原 Main 监听器；再分别只给 B 的 sessionId 或 attachmentId 加一个前导或尾随空格（四种变体）。两键均须按原值精确匹配，不能修剪后代签；以上回执均不得发布 B 的换代事件或消耗待确认项。仅放行完整的 B ACK 后，A → B 通知恰好一次，迟到的 A 字节不增加原输入的模型请求次数。
   - 手机独立核验：同一 B 上先扣住桌面 ACK，手机按自身已应用水位恢复；再反向扣住手机缺口，桌面 ACK 仍可独立结算，手机缺口不得越过，补齐或快照后不重复应用。上述桌面实验不代表手机真实链路已验，模拟窄屏也不算。
6. 同路径不同 Source、同 Source 不同 workspace、不同 Profile 同 Source 均保持 identity/lease/session 隔离。

## 8. 禁止事项

- 禁止创建第二套 Desktop Remote Host、Source manager、Window Registry 或远端业务状态 owner。
- 禁止从 `workspacePath`、target、端口、token、hostname、进程号或显示名推导 `sourceServerId`。
- 禁止旧 scope 穿透到新 generation，禁止按路径 fallback，禁止用 timeout 掩盖未收口的 owner/generation 问题。
- 禁止重连时重放未确认的输入、审批、文件写或其它外部副作用。
