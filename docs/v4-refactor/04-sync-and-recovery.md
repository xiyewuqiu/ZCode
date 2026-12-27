# 订阅与恢复：连接级 resync 是唯一恢复路径

> 当前事实（V4 wire v3）：刷新、gap、慢订阅者溢出、relay 重连、attachment 重建和 CLI runtime restart 都收敛到 connection-scoped 恢复。活跃 subscription 的 gap/fault 走 same-sub resync；只有 attachment/runtime 代际重建才 fresh-subscribe。恢复不改变 desktop `continuous` / mobile `replayable` 边界。

## 1. 订阅生命周期

客户端不能选择 profile。host 从可信 attachment 上下文注入 `connectionId/clientMode/profile`，并只把帧送回拥有 subscription 的端口。

```text
client                  connection facade               CLI publisher
  │ hello(v2, connectionId, trusted clientMode)              │
  │ clientHello(clientId, version, telemetry kind)            │
  │ subscribe(topic, base?) ─►│                                │
  │                            │ inject connection/profile ───►│
  │◄─ SubscribeAck{subId,mode,logEpoch} ───────────────────────│
  │   （ACK response 写出后）                                  │
  │◄════════ initial/online TopicWireFrame(subId) only ═══════│
  │                                                            │
  │ gap / fragment loss ── v4/conversation/resync{subId,base} ►│
  │                         （同连接 single-flight）             │
  │◄──────────── resume；若再次 gap 则 forceSnapshot ──────────│
  │                                                            │
  │ attachment close          │ unsubscribeAll(connectionId) ─►│
```

服务端裁决：

- `base.logEpoch` 与当前 CLI epoch 相同，`base.seq` 是保留窗内可衔接的权威水位、订阅投影兼容且重放在该端预算内：`mode="resume"`，从 `(base.seq, now]` 续传。
- 无 base、epoch 不同、跨越历史缺口、客户端要求 `forceSnapshot`、已知投影能力/profile 改变或合并后超限：`mode="snapshot"`。在线、初订和修复使用同一过滤、编码及 op/字节预算，不得以超大重放绕过慢端隔离。
- 同 `(connectionId, topic)` 重订阅只替换该连接的旧 subscription；另一连接的同 topic subscription 不受影响。
- 活跃订阅的 `v4/conversation/resync` 必须精确命中当前 connection registry 中的
  `subscriptionId`，保持同一 subId/profile/topic；客户端不能借 resync 选择 topic、connection
  或 delivery profile。合法 base 从该订阅者的客户端水位重新裁决，不使用 publisher 的
  `sentSeq` 代替。

subscribe response 只能携带小 ACK，不能内嵌 logical snapshot，也不能返回 `frames[]`（数组整体仍可能超过 1 MiB）。ACK 写出后，initial snapshot/resume 才以普通 owned-port wire notification 发送；客户端完整 assembly 前保持旧 store 或 loading 状态。

`SubscribeAck.logEpoch` 只证明本次 subscription admission 与服务端裁决，**不会凭空创建 resume
base**。客户端若在请求前确实持有一致 projection，且 ACK=`resume` 并确认同 epoch，可继续使用该
已证明的旧 base；ACK=`snapshot` 则立即使旧 base 失效，直到一个完整 owned snapshot 原子 apply。
无既有 base 的 conversation、sessions-index、workspace-config 必须等 logical snapshot 完成 assembly、
schema/checksum 校验并 apply 后才能建立 `{logEpoch,seq}`。若 initial 在此之前 fault/overflow，客户端
必须以 `base:null + forceSnapshot:true` 恢复（或 fresh snapshot subscribe）；禁止用 ACK epoch 拼出
`{epoch,0}`。尤其 sessions-index 的 cold seed 不进入 delta log，伪造 seq=0 可能得到合法空 resume，
却永久漏掉冷会话 baseline。无 valid base 时 delta 一律不 apply；完整 owned snapshot（包括 online
overflow snapshot）仍可建立 base。

### 1.1 ACK 后 physical batch 与 publisher reservation（04B）

三类 subscribe（conversation、sessions-index、workspace-config）的公共 result schema
都是 strict `{ ack }`。CLI publisher 先建立不破坏水位的 reservation，gateway 将该
logical frame 编码为完整 physical notification batch，server 按 request id 保存
`{messages, commit}` 一次性 post-response outbox。NDJSON connection 对每个请求机械执行：

```text
publisher reserve R(frame, stable logicalFrameId, deliveryKind)
                         │
gateway encode R -> { ack, physical notifications[0..k], commit }
                         │
                         ├─ response.result = { ack }
                         └─ requestId outbox = { messages[0..k], commit }

connection: take(requestId)
  -> write(response line)
  -> write every physical notification in order
  -> commit R only after every line entered this connection-owned write queue
```

编码失败、同步 enqueue 抛错或 connection 在 batch admission 中途关闭时不得
commit；下次 reserve 必须返回相同 `logicalFrameId` 与相同 logical content。Node
`Writable.write()` 正常返回（包括 `false` 背压信号）表示该 line 已被当前 connection
接管，此时可以 commit；若稍后异步 EPIPE/close，该 connection epoch 整体终结，旧
subscription/outbox 不会迁移到新管道，客户端必须在新 attachment 上重新订阅。
reservation 在途时的新事件进入下一 buffer，不得被当前 commit 吃掉；退订/
重订会作废旧 reservation，迟到 commit 返回 false；但新 initial encode 在 ACK admission
前失败时，replacement 必须 rollback 到旧 subscription/mapping/flush state，旧客户端不能断流。
没有 initial frame 时 outbox 为空，
只写 response。online frame 使用同一 reserve → encode → emit-all → commit 管线。

每个 reservation 必须由 publisher 权威赋值 `deliveryKind`，encoder 将它原样写入
每个 physical notification：subscribe admission 产生 `initial`，普通 flush（包括
publisher 自主 buffer-overflow snapshot）产生 `online`，显式
`v4/conversation/resync` 产生 `recovery`。同一 logical frame 的所有 fragment 必须携带
相同值，assembler 对不一致 fail closed。UI 禁止根据“刚调用过 subscribe/resync”、
Promise continuation 或收到帧的数组位置猜测类型；迟到 online duplicate 也不能消耗
recovery 标记。

host facade、UI transport 与 task-index syncer 在 ACK 生效前暂存的是 physical
wire，最多 1,024 帧、32 MiB transport bytes。ownership 判定必须在 assembly 之前；
foreign `subscriptionId` 不得消耗 assembly 内存。暂存溢出必须清空整批并显式
失败/标记 `fault.subscription.initialFrameStagingOverflow`，禁止只 shift 最旧分片。
stale generation、unsubscribe 与 close 同时清除 staging、assembly 和超时引用。

### 1.2 same-sub resync 与 reservation 作废

`v4/conversation/resync` 的公共参数/结果固定为：

```ts
interface ConversationResyncParams {
  subscriptionId: string;
  base: { logEpoch: string; seq: number } | null;
  forceSnapshot?: boolean;
}
interface ConversationResyncResult {
  ack: SubscribeAck; // subscriptionId 保持不变
}
```

server 与 subscribe 使用同一 post-response outbox：先写 strict `{ack}` response，再按序写完整
physical recovery batch，全部进入 connection-owned queue 后才 commit。resync admission 会立即
supersede 该 sub 的旧 reservation；旧 reservation 的迟到 commit 必须返回 `false`。旧 reservation
之后进入的权威事件仍由新 recovery snapshot/replay 覆盖，不能因 supersede 丢失。

`base` 满足 §1 的续传条件且未要求 `forceSnapshot` 时回 `mode="resume"`，从
`(base.seq,currentSeq]` 重新生成 replay；其他情况回 `mode="snapshot"`。同一连接的另一个 topic、
同 topic 的另一个 connection 均不受影响。

### 1.3 代际与排空

- 只有未提交且仍是当前 initial 的 reservation 可回滚 replacement。期间发生的事件不能套用新连接能力回填旧订阅，旧订阅恢复后须补齐或取最新快照。初帧已提交后，即便又有 online/recovery 在途，旧 rollback 也不得生效。
- 同一 epoch 重物化替换历史时，已发布水位不得回退或表示不同基线；旧 projection 的在途帧作废。仅补控制状态且历史结构不变时可从旧水位发送完整修订 patch，保留已分页窗口。
- `unsubscribeConnection` 作废对应 publisher 上该连接的订阅和待发帧，不影响其他连接。`dispose` 封闭实例并作废全部旧句柄。`hasPendingAdmission` 只统计尚未 commit 的本地批次；`hasPendingDelivery` 还包括可稍后修复的缓存、快照意图和水位差。执行排空不能把慢观察者、保留日志、客户端 ACK 或已提交帧当作未完成执行。

## 2. 客户端规范 apply

客户端先把 wire v3 的 physical fragment 还原为一个 logical topic frame，并保留信封中
权威的 `deliveryKind`；只有 envelope、类型、长度、fragment 总数与 checksum 全部通过，
才原子 apply。缺片、重复冲突、checksum 不符或 assembly 超限都不得部分修改 store。

assembly 之前先执行每 subscription 的 `logicalFrameOrdinal` 单调闸门：小于已完成/
fault/timed-out ordinal 的 wire 静默丢弃；同 ordinal 仅允许同 `logicalFrameId` 的重复片，
换 id 必须产生 `proto.frameAssemblyOrdinalConflict`；更高 ordinal 可 supersede 当前残片，
但 consumer 因同批 fault 执行 abort 时必须保留 ordinal tombstone，直到 unsubscribe 清理。

```ts
function onLogicalFrame(store, frame, deliveryKind) {
  if (frame.topic !== store.topic || frame.subscriptionId !== store.subscriptionId) return;
  // 先校验安全整数区间、ACK 绑定的 epoch、snapshot 身份与水位（见 §2.1）。
  // 无权威 base 的 delta、非法区间或矛盾的快照均不得进入下述 apply。
  if (frame.payload.kind === "snapshot") {
    if (isOlderSnapshotInSameEpoch(store, frame)) {
      if (!store.hasAppliedBase) requestForcedRecovery(store);
      else if (deliveryKind === "recovery") markRecoveryFrameSeen(store);
      return;
    }
    store.replaceAll(frame.payload.snapshot); // 整体替换
    store.logEpoch = frame.payload.snapshot.logEpoch;
    store.seq = frame.toSeq;
    store.hasAppliedBase = true;
    // online overflow snapshot 是权威全量，可建立 base，但不能冒充 recovery 收口 flight。
    if (deliveryKind === "recovery") markRecoveryFrameSeen(store);
    return;
  }

  if (frame.toSeq <= store.seq) {
    // aligned `(N,N]` 或已被更新 snapshot 覆盖的 recovery 仍是有效 logical frame。
    if (deliveryKind === "recovery") markRecoveryFrameSeen(store);
    return; // 迟到/重复，不改 projection
  }

  if (deliveryKind === "online" && store.recoveryFlight) {
    // recovery 已 apply 后的 residual online 交给 ACK 后 successor；此前的 online
    // 已被本次 recovery 的权威区间覆盖。两者都不能消费当前 recovery flight。
    if (store.recoveryFlight.validFrameSeen) markSuccessorRecoveryNeeded(store);
    return;
  }

  if (frame.fromSeq !== store.seq) {
    requestResyncOnce(store, {
      base: { logEpoch: store.logEpoch, seq: store.seq },
      forceSnapshot: store.lastSubscribeMode === "resume",
    });
    return;
  }

  applyDeltasAtomically(store, frame.payload.deltas);
  store.seq = frame.toSeq;
  store.hasAppliedBase = true;
  if (deliveryKind === "recovery") markRecoveryFrameSeen(store);
}
```

封闭规则：

1. 合法 snapshot 永远整体替换，绝不 merge；同 epoch 低水位不得回退，同 seq 可由权威重新投影。
2. delta 的 `toSeq <= localSeq` 永远不重复修改 projection，也不产生额外 resubscribe；若它是完整、有效的
   recovery logical frame，仍需标记该 flight 已收到交付。
3. 第一个 gap 只创建一个在途 resync；在 `deliveryKind="recovery"` 的 logical frame 完整校验并被接受前，后续 gap/fault
   复用同一 flight，而不是在 RPC ACK 到达时提前清除。
4. 只有 `deliveryKind="recovery"` 的 `resume` frame 再次断档，才把同一 flight 升级并再发一次
   `forceSnapshot=true`；状态必须跨过同步 ACK activation 存活，禁止无限 resume 循环。
5. snapshot/resume logical frame 分片期间，旧 store 继续可读；assembly 完成并校验后一次性替换/apply。
6. `base` 与投影同生共死：刷新丢失内存投影时不能只保留 seq；subscribe ACK 也不能单独
   建立 base。只有 initial/recovery/online logical frame 原子 apply 后的 epoch/seq 才可续传。
7. original subscribe 的 initial assembly fault 一旦进入 same-sub recovery，必须清除
   `awaitingInitial`；随后的 recovery gap 优先按 recovery 规则升级，不能误走 fresh subscribe。
8. resync ACK 不是恢复完成。ACK 后若 30s 内连一个完整 recovery logical frame 都未得到（零 wire/整批
   丢失也包括在内），普通 resume 尝试升级一次 force snapshot；UI 的 force 尝试再超时进入明确
   ERROR，task-index 则只对故障 topic fresh-subscribe，不影响 sibling。
9. recovery logical frame 已完整校验并被接受（mark seen）后、ACK continuation 前若同批又出现非重复 online frame/gap，
   不得被旧 flight 吞掉；ACK 收口旧 flight 后立即从新 applied base 启动普通 successor resync。
10. `markRecoveryFrameSeen` 只标记权威 recovery logical frame 已完整到达；它与 ACK 两个条件都满足后才
    收口 flight。aligned `(N,N]` 或已被更新 snapshot 覆盖的 recovery 虽不改 projection，也必须标记，
    避免零变化恢复永久悬空。
11. **确定性内容 fault 不走瞬态阶梯。** 规则 3/4/8 的升级默认 fault 是瞬态的（丢片、超时、校验和
    不符，重投一次可能就好了）。`proto.frameAssemblyInvalidPayload` 不是：字节已过
    length/checksum/UTF-8/JSON 四道关，被拒说明客户端读不懂对端发来的**内容**，而 `resume` 档只会把
    同一批 delta 再投一遍。因此这类 fault 直接发一次 `forceSnapshot=true`（唯一可能产出不同字节的
    手段——快照是重新生成的，可能已不含那份内容），**跳过 resume 档**；强制 snapshot 仍被内容拒绝时
    停手，终态写 `fault.subscription.contentRejected` 而不是 `recoveryFailed`，且 sessions-index 不排
    退避重订阅（那对确定性失败是永不收敛的循环：清空投影 → 重订阅 → 再被拒）。自愈路径仍在：
    runtime 换代、fresh connect、用户重连都会重新订阅。判定函数与两个 code 见
    `packages/shared/src/zcode-protocol-v4/wire-fault.ts`；其余 reason code 一律仍按瞬态处理——把瞬态
    误判成确定性会让本该自愈的 gap 停在原地，那比多一次无用重试更坏。

    实测代价（2026-09-21，sess_4142de31）：一张工具卡载荷多带两个键，阶梯在同一份内容上烧掉三帧后
    fail closed，用户手动「重新连接」两次、每次再烧三帧，会话再也打不开。装饰载荷本身的兜底见
    10-protocol-spec §4.4.5（display 在信封层不设门）。必填字段与未知行类型的偏斜此前没有后备，
    本规则只能把订阅停在那里；真正的后备是规则 13 的逐行降级，它让本规则的终态变成**只有信封
    自身损坏才可达**。

12. **fail-closed 链路的日志必须走 `logger.lifecycle`。** renderer 的 `logger.warn` 在生产构建下是
    完全的 no-op（`packages/ui/src/logger.ts` 的 `isRendererProductionBuild`），所以打包版里这条链路
    原来一行都不落盘：组装拒收、recovery 起因、fail-closed 终态全部不可见，而用户报 bug 时带的正是
    打包版日志。2026-11-03 查一次 `fault.subscription.contentRejected` 时即卡在这里——dev 构建可以
    证明未触发，打包版既无法证实也无法排除。下列四处一律用 `logger.lifecycle.warn`：

    | 位置                                           | event                                        | 回答的问题                                 |
    | ---------------------------------------------- | -------------------------------------------- | ------------------------------------------ |
    | `topicWireDecoder` 组装拒收                    | `v4.topic_wire.physical_assembly.rejected`   | 哪个 topic 的哪一帧被哪个 reason code 拒了 |
    | `conversationProjectionStore` recovery 起点    | `v4.conversation.store.recovery.started`     | 这次 resync 的起因是什么                   |
    | `conversationProjectionStore` fail-closed 终态 | `v4.conversation.store.recovery.fail_closed` | 终态 code 是内容失败还是传输失败           |
    | `sessionsIndexStore` fail-closed 终态          | `v4.sessions_index.recovery.fail_closed`     | 列表被清空的原因，以及是否排了重试         |

    recovery 起因由调用点以 `RecoveryReason` 显式给出，不从状态反推：六个入口（`staleAuthority`、
    `deltasWithoutBase`、`applyGap`、`contentFault`、`assemblyFault`、`acceptedInputSilent`）原先都不
    记录，日志里只能看到一次 resync，无法区分是内容拒收还是 authority 失效。新增入口必须同时登记
    reason，否则这条链路会重新退化成不可归因。消息流级别的高频日志仍用 `logger.debug` / `logger.warn`，
    不要借本规则把它们搬进生产包。

13. **阶梯的最后一级必须不可拒绝。** 规则 11 把确定性内容失败直接送到 `forceSnapshot`，但那一级
    走的是同一个全帧 schema，所以「读不懂一行」和「读不懂一帧」是同一件事——一行坏掉，整个会话
    消失。阶梯的最后一级可被拒绝，阶梯就没有终点。

    按失败粒度分三档，不是统一放宽：

    | 区域                                                                            | 严格性       | 理由                                                               |
    | ------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------ |
    | A 区（`control`、`availability`、`inputRouting`、`config`、`queue`、`usage` …） | **严格不变** | 这些驱动行为。读不懂还继续操作会话，比拒帧更坏                     |
    | snapshot 的 `rows.window`、`rows/range` 的历史回补                              | **逐行降级** | 这是展示历史。版本偏斜应该降级，不该湮灭                           |
    | `payload.deltas`                                                                | **严格不变** | 丢一条 delta 会让投影与权威发散，那比重连更坏；继续 fault → resync |

    三档合起来闭环：deltas 仍严格 → 仍触发 resync → resync 产出 snapshot → snapshot 的 B 区恒可解析
    → 阶梯有了必定能落地的终点。`contentRejected` 因此从常见终态退化成信封级损坏才可达。

    降级产物是消费端合成的**占位行**（`kind: "unreadable"`，定义见 10-protocol-spec §4.4.9），
    它不上 wire，只保留 `RowBase` 中最稳定的四个字段与原始 `kind` 字符串。占位行保留原 `rowId`
    与 `turnId`，所以顺序、分轮、游标分页和 `totalCount` 都不变——降级不得改变行的身份与位置，
    否则「少一行」会变成「错位的一屏」。

    代价与补偿同 §4.4.5：偏斜变得安静，所以构造侧与镜像侧的 parity 测试是发现它的手段，不是让
    线上订阅去发现。占位行在界面上必须可见且说明原因，不能静默消失——静默丢行会让用户以为消息
    丢了，那是比错误面板更坏的失真。

### 2.1 Conversation 投影、历史游标和释放边界

```text
SessionDataLayer 连接 → topic entry → 同 entry 的租约共享一个 store
  subscribe ACK 绑定 subId / logEpoch → activate → 校验 logical frame → 原子发布 snapshot + ready
  同 sub gap/fault → resync(已有 base 或 null) → 同 sub、同 epoch ACK + 有效 recovery → 续流
  已就绪投影 → rows/range(首行之前) → 仍属本次读取 → 前插到最新窗口，不推进订阅水位
  末份租约释放 → keep-warm 到期 / forget / dispose → 移除路由、关监听、退订视图
```

- 两种 delivery 共用此边界。换订阅先撤旧路由；旧 ACK、帧、fault、恢复结果不能修改新代。仅 fresh subscribe ACK 可绑定新 epoch，same-sub ACK 不得改写它。仅保留的旧画面不是 base。旧 epoch 的高 seq 不能压住新 epoch 的低 seq。若 recovery 完整帧先于 ACK 回调，当前 flight 只暂持该帧引用，核对 subId、epoch 与 mode 后才发布；不积压 online，后继缺口仍按规则 9 续传。在线快照仍可独立建立 base。
- `fromSeq/toSeq` 是非负安全整数，`fromSeq <= toSeq`；`(N,N]` 只允许空 delta，过滤后的 `(N,M]` 可无操作但仍推进至 M。delta 本身无 epoch，依赖当前订阅和已应用的同 epoch base。snapshot 核对会话、ACK epoch、`fromSeq=0`、`seq=toSeq`。不一致走同订阅有界恢复，起因分别记 `snapshotInvalid` / `applyGap`，不循环 fresh subscribe。无行变更不复制历史窗口。
- 单页与目录共用一次在途读取。仅接受同订阅、同 epoch、未换整份快照、未被裁剪或历史补丁作废的结果；按请求时的水位设下界，不因尾部流式增长拒绝历史，也不以查询 `atSeq` 替换订阅水位。按 rowId 严格前移、升序去重；不前进时停止。目录每批仍最多 25 页，页内不重复共享，提交时一次拼入最新尾窗；更早的部分继续按需上翻。
- 验收：先接新 ACK 再投旧帧；在 ACK 与 snapshot 之间发送恰好衔接旧画面的 delta；交错空进度帧、逆序区间、低水位 recovery 和新 online snapshot；分页中插入尾部增量、同首行快照、分支截断或换代，旧 `finally` 不清新请求；同 topic `forget → acquire → 旧 lease.release` 不动新 entry。关闭只释放视图资源，不停止 CLI、不重发命令、不复制 CommandInbox。

### 2.2 B11 静态验收场景

B11 的三个状态所有者必须保持单一路径，不引入协议字段或第二个输入队列：

- **投影与水位**：`ConversationProjectionStore` 独占 `{snapshot, projectionReady, activeSubscriptionLogEpoch, recoveryFlight}`。新 ACK 先绑定 `subscriptionId/logEpoch`，旧代 ACK、旧帧、迟到 cleanup 均不得写入新代；snapshot 只能整体替换，delta 只能从当前 `seq` 衔接，`toSeq <= seq` 的重复帧静默丢弃。恢复 ACK 与 recovery frame 交错时只保留一个在途 flight；flight 期间抵达的 online 只记录水位，不缓存第二份 delta，待 recovery 收口后从新 base 继续一次 successor resync。
- **历史与去重**：`rows/range` 读取固定发起时水位，尾部流式增长不抬高回包 `atSeq` 的验收下界；每页及跨页按 `rowId` 升序去重，游标不前进即停止，查询结果不能推进订阅 `seq`。旧历史请求的 `finally` 不得清掉更新代的请求或 `loadingOlder`。
- **输入显示与释放**：已发命令只存在 `optimisticCommands` overlay，按 `commandId` 去重，并由权威 queue/row/marker 对账收口；不得在 UI store 再建一份可执行 queue。`SessionDataLayer` 与 workspace registry 的 lease/release 必须幂等；`forget/dispose` 立即撤销路由、监听、timer 和 subscription，keep-warm timer 只能释放它创建的原 entry；换代移出的旧 registry entry 在最后一个 lease 释放后清场，不得影响新 entry。

- **并发验收**：换绑期间让旧 service 的 lifecycle 回调及 ACK 在同号新订阅后抵达，旧清理不能通过复用代理调用新端口。只读 owner 失联后投递 `ready` 或 runtime 重建均不得触发接管；显式重挂只订阅，不附带旧初始化操作。两窗并发加载目录共享同一批次，预算耗尽但仍有历史返回非终态 `stale`，相同计划目录 revision 不排第二次读取。同一增量先追加后裁剪的行不是输入确证。

上述验收只约束 renderer 的状态、时序和资源所有权；wire schema、RPC 参数/结果及 `CommandInbox` 不在 B11 修改范围内。

## 3. 自动恢复触发矩阵

| 触发                        | 客户端/host 动作                                                                    | 权威恢复结果                                                   |
| --------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------- |
| 页面刷新、新 pane、新设备   | 无合法 base 时 subscribe                                                            | snapshot                                                       |
| 短断，内存投影仍在          | 带 `{logEpoch,seq}` subscribe                                                       | resume 或 snapshot                                             |
| delta gap                   | single-flight `v4/conversation/resync`                                              | resume；再 gap 强制 snapshot                                   |
| `sendText` 已 `accepted     | duplicate`，短暂宽限期后同 `sourceCommandId` 的 queue item / real-user row 仍不可见 | 当前 owned subscription single-flight `v4/conversation/resync` | resume 或 snapshot；只恢复投影，不重放 command |
| fragment 缺失/checksum 失败 | 丢弃整个 assembly + resync                                                          | 不产生半应用状态                                               |
| subscriber buffer 超限      | publisher 清空该 sub buffer、标 resync                                              | 下一次只发最新 snapshot                                        |
| relay/attachment 重建       | 完成 v2 握手后自动重订阅全部活跃 topic                                              | 新 subId；旧帧丢弃                                             |
| CLI runtime restart         | 新 `logEpoch`；客户端自动重订阅                                                     | snapshot；旧 base 不续传                                       |
| port close                  | host `unsubscribeAll(connectionId)`                                                 | 释放 buffer/assembly，不影响其他连接                           |

手机 relay/main 只透传 payload 与连接生命周期；raw adapter 的 `onSaturated/onDrained` 由 desktop main
写入 owning attachment 的 `connection-flow-v1` MessagePort sideband，再由 host 以 trusted
connectionId 送进 CLI。main/relay 不能缓存 snapshot、补 gap、维护 seq 或自行选择 pause target。
桌面 MessagePort 使用同一严格 control/binary 区分，只是 continuous 本地链路通常不会触发网络级拥塞。

conversation、sessions-index 与 workspace-config 各自持有独立的
`{subscriptionId,appliedBase,recoveryFlight,recoveryFrameDeadline}`。一个 topic 的 gap/assembly fault 只能恢复自己，
不能清空健康 sibling；task-index 的 pre-ACK overflow 必须退出 paused 状态并 fresh-subscribe，不能
永久 freeze。CLI runtime restart 只失效 runtime 与旧订阅，不销毁 workspace 级持久 frame emitters；
现有 listener 收到 restart 信号后，各活跃 store 恰好 full re-subscribe 一次。真正 workspace/service
teardown 才 dispose emitter 与 listener。

## 4. 三类易失状态，不是离线队列

```text
1. subscriber flush buffer（每 subscription，毫秒级）
   filter + coalesce 后 ≤500 ops 且 ≤max(1 MiB, snapshot 上界)；连接关闭即丢

2. fragment assembly（每 logical frame）
   ≤16 MiB；完整校验后原子 apply；失败即丢并 resync

3. session event log / projection（CLI 权威）
   event log 有界；projection 始终能生成最新 snapshot
```

服务端不为离线客户端积压 per-client 持久事件队列。长断回来要么回放仍在窗口内的权威 event log，要么直接 snapshot。一个慢手机 subscription 的 flush buffer 溢出只能让它自己 resync，不能阻塞桌面或同窗口其他 pane。

这里的“无离线事件队列”不等于“无输入队列”：所有已经提交的 busy/running 输入都进入 CLI/runtime 的唯一 `CommandInbox` FIFO；该输入队列是 conversation 业务事实，见 [10-protocol-spec.md](./10-protocol-spec.md) §4.2.5/§6。

## 5. Command 与输入恢复

UI 为已发出的普通文本/goal 保存 24h pending-command registry，包含可重发 payload；敏感 interaction 只保存 digest。QueueItem/guided projection 出现即删除对应记录；registry 只覆盖权威投递未知窗口，不是第二份 queue。

```text
send(commandId, payload)
        │
        ├─ ACK / queue / row 到达 ──> 用 sourceCommandId 对账
        │
        └─ 重连或 ACK 丢失 ────────> commands/query[{sessionId,commandId}]
                                      │
                                      ├─ accepted/duplicate    -> 已准入，输入仍等权威投影或终态
                                      ├─ noop/明确拒绝或失败    -> 终态清账
                                      ├─ discarded queue/guide -> 静默清账
                                      ├─ discarded startNow    -> 用户确认后才能用新 command 重发
                                      ├─ outcomeUnknown        -> 提示核实，不重发、不解锁首发目录
                                      └─ unknown/查询不可用     -> 保留待确认线索，不呈现新错误
```

CLI queue 只保证当前进程内可靠。CLI restart 时，已 admitted 但尚未进入 transcript 的 input 不自动恢复为可执行 queue，而是在 discarded input ledger 写入 tombstone；`commands/query` 返回 `failed` + `fault.command.inputDiscardedOnRestart` + 持久 `delivery`。ledger 只用于证明“该输入已被明确丢弃”，不能携带自动执行语义。UI 对 `queue/guide` 静默清账；无权威结论的 `unknown` 保留待确认线索直到明确结果、权威投影或既有 TTL，不呈现错误；只有未进入 transcript 的 `startNow` 保留原文本和附件引用，待用户确认后以**新的 commandId** 重发。

服务端幂等内存分层为 `in-flight pinned / live queue-or-guide pinned / settled LRU`；512/session
上限只作用于 settled。query 与 execute 使用同一 key gate，持久化回源按 session 建一次惰性索引并由
新 anchor/marker/child/discarded 事实增量更新。任一持久化读取失败必须返回
`fault.command.queryUnavailable`，不能伪装成 `unknown`；`unknown` 本身不缓存。

### 5.1 G51 断线、只读与审批验收（待运行）

```text
desktop-continuous 直流 / web-remote-replayable 快照与补缺
  → 原 attachment + runtime + 会话订阅 → live 且投影就绪 → registry 只读查账
    → 原 workspaceKey、sessionId（首发另查 null）、commandId、原条目仍有效 → 结算
    → 换绑、退订、旧批次或旧请求 → 不回写新视图、不续发、不代退新订阅
  → 用户操作 → 当前可写 pane + 原目标复核 → Host owner/lease → CLI CommandInbox 唯一准入
```

两端共用原命令与查询协议。`workspaceKey = workspaceIdentity?.trim() || workspacePath`；远端路由还要匹配原 attachment。只读视图可查账、查看并关闭未知提示，不能借恢复、审批或 Settings 回调写入。关闭只隐藏提示，不改 CLI 事实。以下按真实命令号计数，跨连接物理帧重投不计新命令。

| 编号 | 前置与操作 | 预期 |
| --- | --- | --- |
| G51-1 | 发送后扣 ACK，重连分批查 65 项；交错 `unknown`、`queryUnavailable`、查询异常、重复或错键结果和已提交行 | 每批至多 64；无结论不清账、不续 TTL、不显示新错误。已命中本端 queue/真实用户行/对应 marker 的条目不复活；查询不发送命令。 |
| G51-2 | `failed/fault.command.outcomeUnknown` 后刷新、只读打开、关闭提示，再投旧失败或丢弃 | 使用已有未知文案；不能重发、诱导重试审批或按失败释放首发。刷新后原首发查账仍无结论时，只结束当前视图等待，不解锁草稿；同一次查账不重复通知。关闭只隐藏提示，不作废正在查询的确证；明确接纳或权威投影消除未知。 |
| G51-3 | 新连接、同名会话或同号订阅已生效，再释放旧连接 ACK、查询、生命周期回调及清理 | 旧连接不改新代状态、不发下一批、不经换绑后的代理退订；同一 live 代的流式更新不重复查账。 |
| G51-4 | 从 A 切 B、切只读或换同号请求，触发旧权限/问答/插件/Hook 回调及迟到响应 | 按当前订阅代、交互身份及 Hook 的工作区、会话、flow、generation 和原目标验证。旧回调不审批、不暂停、不清后继表单、不写后继错误；重复提交只发一次，敏感内容只记摘要。 |
| G51-5 | 对已丢弃输入分别注入 queue、guide、缺 disposition 和明确 startNow；更换工作区、关闭提示、过期、连点重发 | 仅 `failed/inputDiscardedOnRestart` 且 `inputDisposition.delivery=startNow` 的有效输入可由原工作区可写入口确认一次。缺证明的旧记录等重新查证；首发以 null 桶、新会话号和新命令号提交，保留原正文、附件与归属。其余不重发。 |
| G51-6 | 两个 pane 同时观察同一会话；撤下 A，B 仍在；再重挂复用相同 subscriptionId，迟到返回旧查询和旧审批 | 同代共享查询，A 清理不影响 B；新代独立查账，旧结果不推进下一批、不回写。并行首发查询不因另一个视图退出丢失。 |
| G51-7 | 执行已变，旧按钮或快捷键发起停止；模拟缺 session、空白执行号及握手期间换代 | 无目标命令不得上 wire；有目标也只能按原执行号发送，不能自动重定向到下一轮。 |
| G51-8 | 父会话裸创建、带首输入创建、`editUserQuery` 换成副屏后断线；刷新后再次发起同一动作，注入原号查询不可用、仅 child、child 与同号输入、异号输入、另一工作区同名父会话 | 仅查原父会话和 commandId。编辑还需同一原始行、实体和新正文，不复投分支裁剪。裸创建凭 child 确证；有首输入还须 `input.inputId` 命中原命令。只有 child 时可查看，保留线索和正文，不新增 child、不合成 ACK。 |

最终不变量：每条已提交输入必须且只能处于 `queue / guided row / transcript / explicit rejected|failed|discarded` 之一。ACK 丢失、gap、重连或 restart 都不能造成“UI 已清空、权威层无记录”。

镜像不变量（renderer 侧）：一条输入一旦被权威接管（ACK accepted/duplicate，或 queue/row/marker 的 `sourceCommandId` 对账），composer 中属于这次提交的正文必须被清空，且这一义务不随 composer 组件实例消亡。传输层失败（如远端 ChannelClient dispose）只是“ACK 未知”，不是“未 admission”：正文可先恢复回草稿，但要把 `{commandId, text}` 登记到 `composerSubmissionSettlement`（模块级、仅内存），由它持有 registry resolution 订阅；pane 因断连卸载重建后，新 composer 回填草稿时向它认领结算。用户已在回填正文上继续编辑时不清空；failed/discarded 终态删除登记并保留正文；unknown 不是终态，保留登记与结算订阅。
