# S4-3 规格与实现对照复核（Wave 3.6）

2026-12-28（UTC+8），基线 `31c9d0e2` 加本轮未提交工作树。此次复核 C5、C8、C9 的补充合同与实现、Team 关闭、浏览器候选和退役符号；其余保留历史取证，不视为全量重审。**取证时 CLI 未出终态，未取得覆盖本工作树的 Verify run。静态预检、源码分支和已落盘断言都不是运行通过证据。**

> Wave 3.5 历史基线：`ae0a8215` 加当轮工作树，覆盖 C3 挂接、C6 关闭、C8 末帧、模型候选与旧导出，其余沿用 Wave 3.3。`52134630806` 仅覆盖原提交。历史行号与验证记录按当轮快照解读。

## 口径与统计

按 `git log --name-status` 的新增记录取集：`b2a84530` 新增 10 个专题（另有 README 索引），`0c590328` 新增 `agent-team-runtime.md`。前轮误计的 `desktop-agent-evolution.md` 是已有路线图，保留其有效边界说明，不进分母。补入 `shared-wire-validation.md`。范围为 `docs/specs/` 下这 11 个文件，不把相邻旧规格、退役功能、实现拆分或重复的补充合同另算。

| 规格（含验收行号） | 场景 | 已实现 | 部分 | 未做 |
| --- | ---: | ---: | ---: | ---: |
| local-central-service.md:51–56 | 6 | 1 | 5 | 0 |
| multi-surface-attach.md:33–37,58–62 | 5 | 3 | 2 | 0 |
| command-admission.md:185–202 | 12 | 9 | 3 | 0 |
| indexing-enhancer-v3.md:46–53 | 7 | 6 | 1 | 0 |
| source-authority-reconnect.md:84–91 | 6 | 2 | 4 | 0 |
| cross-window-takeover.md:137–143,144 | 8 | 5 | 3 | 0 |
| external-api-control-plane.md:169–180 | 12 | 10 | 2 | 0 |
| session-execution-recovery.md:144–156 | 13 | 12 | 1 | 0 |
| context-economics.md:161–167 | 7 | 4 | 3 | 0 |
| agent-team-runtime.md:147–152 | 6 | 2 | 4 | 0 |
| shared-wire-validation.md:7,26–32 | 8 | 7 | 1 | 0 |
| **合计** | **90** | **61** | **29** | **0** |

**实现与验证分开计。** 已实现指主要分支有静态证据；部分指存在具体缺口或未串证的子条件；未做（历史称「缺失」）指整项没有实现入口。**待验**指缺本次运行证据，可与已实现、部分并存，不再相加。零项未做不代表子条件全满足。取证时这 90 项均无覆盖当前工作树的运行结论。

Team 按 AT01–24 合写的六组计；共享 wire 含内部恢复事件一条和七条可重复验收（去掉前者为 89 项：60 已实现、29 部分、0 未做）。C3 同 ID 合并。C5-8 三个复现、C8-2、C9-4 和 AT19–20 增补均回填原行，RMD、MCP 及导出核对不进分母。

行号从 1 起。路径前缀：`D` = `packages/desktop/src`，`S` = `packages/services/src`，`Z` = `S/zcode-agent`，`W` = `packages/web/src`，`U` = `packages/ui/src`，`X` = `packages/server/src/external-api`，`P` = `packages/shared/src`，`E` = `packages/context-engine/src`，`K` = `apps/zcode-cli/packages/core/src`，`B` = `apps/zcode-cli/packages/bootstrap/src`，`V` = `B/zcode-protocol-v4`，`T` = `apps/zcode-cli/packages/cli/src/terminal-attachment`。后文可沿用已定义的文件别名。

## Wave 3.3 拆分对照

`architecture-policy.yaml:211–223,691–715,2010–2047` 将 23 个新增实现文件归入 3 个既有 managed 模块，未新增例外。下表行数仅指入口文件，由 HEAD 到工作树；不把移出的代码当成删除的能力。抽查的原件复核、准入与清理顺序仍由原所有者负责，未见新增并行权威；这不是全量语义等价证明。

| 入口（HEAD → 工作树行数） | 归属与新增文件 | 关键顺序与等价边界 |
| --- | --- | --- |
| `D/main/sessionResidentHub-implementation.ts` 1902 → 541 | `desktop-local-execution`，2 个 | `sessionResidentHubRouting.ts:71–110` 持有 Host、session、lease、pending 表 → `sessionResidentHubSubscriptions.ts:29–92,170–217` 在同一实例上处理挂接和回执 → 入口 `:37,244–303,465–535` 复用该实例重绑和分派。重绑不另发写代，接管仍由 Routing 复核。 |
| `Z/zcodeAgentService-implementation.ts` 7195 → 451 | `node-bootstrap`，14 个 | 入口 `:62–89,237–297` 创建一次 state，组合 routes、policy、clients 与 RPC 方法，再安装写闸门；`Z/zcodeAgentServiceState.ts:198–225` 持有 client/session、临时路由及 child 登记。命令发出 → 复核原 Worker、父路由和 ACK → 按实际 accepted 结算临时路由，不另建 accepted 表。 |
| `S/context/contextService-implementation.ts` 1139 → 494 | `node-bootstrap`，1 个 | 入口 `:62–69,189–219,316–349,491–492` 从同一个 pool 取得队列、借用、撤权与释放操作；`S/context/contextServiceEngines.ts:132–146,189,218–220,275–320,668–677` 管引擎及退休集合。删除仍在排队前固定目标，排空后经注册表锁复核，不另建 enablement。 |
| `K/subagent/runner-implementation.ts` 3602 → 468 | `cli-session-execution`，6 个 | 入口 `:118–119,174–198,338,440–465` 选用注入的 registry 或创建缺省实例，前台、后台和等待共用它；`runner-lifecycle.ts:551–579,634–644` 按原登记回滚，`runner-settlement.ts:39–58,360–378` 复核登记和执行代。关闭仍先尝试停止，再取消、排空、释放并汇总异常。 |

`S/session/index.ts:8` 公开导出 `buildPerTurnChangeSummaries`；`S/node-bootstrap/module.ts` 的依赖清单包含 `session`。摘要的公开入口不是对 `taskChangeSummary` 实现文件的跨模块深引用。

## 1. 本地中央执行服务（C1）

`Hub` = `D/main/sessionResidentHub-implementation.ts`；`Routing` = `D/main/sessionResidentHubRouting.ts`；`Subs` = `D/main/sessionResidentHubSubscriptions.ts`；`Root` = `D/main/localExecutionProcess.ts`；`Central` = `S/localRuntimeComposition/centralService.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 双窗冷开、空库、重复组装 | 部分 | `Root:19–42`、`Hub:47–68`、`Central:33–36,73–117`、`S/localRuntimeComposition.ts:77–122` 先登记单根再等待启动；两窗同时阻塞读库时均不早就绪且握手零 Worker 未完整串证。 |
| 2 单 Worker、只读与管理面 | 部分 | `Central:144–152`、`S/node.ts:1827–1843,2065–2072`、`D/host/sessionResidentAgentService.ts:385–429` 分隔 spawn 和写权；重挂期间管理面插件、MCP 可用性未逐项闭合。 |
| 3 首读前断开、退出、探测期间进出工作 | 部分 | `S/localRuntimeComposition/windowSurface.ts:20–40` 连接后复查；`Central:81–117`、`S/node.ts:1827,2674–2694` 有存活和关闭屏障；尚不足以证明所有异常均回收扫描与传输且探测必失效。 |
| 4 项目库/worktree 等待中关闭 | 已实现 | `S/node.ts:1829–1843,1856–1879,2674–2694`、`Central:125–143`：闸门与预留提交前复核原服务，已进入操作由 runWhileOpen 和关闭屏障收尾。 |
| 5 最后一窗、重开与显式退出 | 部分 | `Hub:47–68,244–307`、`Root:19–42`、`D/main/desktopHostProcess.ts:912–953` 保留/重用根并拒绝 closing；未串完真实 exit、审批排空及独立 Server/远端隔离。 |
| 6 接线、InitLocal 和 A 窗交付失败 | 部分 | `Root:36–70`、`D/main/desktopHostProcess.ts:899–953,976–993`、`Hub:57–128,148–165` 有注册、端口关闭与路由边界；延迟 exit 禁止再 fork、serve 已送达后只撤 A 且 B 继续的完整异常路径未确认。 |

## 2. 多端挂接（C3）

`Web` = `W/platform/webAttachment.ts`，`Android` = `packages/android/app/src/main/java/com/example/zcode_mobile`，`AndroidTest` = `packages/android/app/src/androidTest/java/com/example/zcode_mobile`。覆盖规格 82–95 行的原值与入口收口。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| W1 冷挂接 | 已实现 | `W/session-attach/index.ts:17–50`、`W/main.tsx:88–110,188–195` 区分普通与定向入口。`Web:32–62` 由 `W/session-attach/controller.ts:156–170` 与普通连接入口共用，拒绝 server-info 关键字段首尾空白。`Web:446–457` 仍先校验形状，再逐字比对原始 row；不是本轮新加的路由校验。 |
| W2 观察、拒写仍可读 | 部分 | `W/platform/webAttachmentSession.ts:40–102`、`U/v4/SessionPane.tsx:708,4156–4221,4747–4753`、`T/client.ts:404–447` 有代理和写守卫；`W/main.tsx:281–286,454–461` 按 ready attach 的当前 attachment 与未撤销 signal 放行交互，普通 Root 仍单独检查 connect attempt signal；旧对话框、拖放、审批等所有手势零写尚未逐路证实。 |
| W3 断线、缺口与旧 ACK | 已实现 | `packages/client/src/session-attach/controller.ts:60–134,157`、`W/main.tsx:358–424,485` 绑定当前代；`T/client.ts:297–365,453–484`、`T/controller.ts:271–301` 重建游标与连接，不补造 epoch、不重送原输入。 |
| C3-A 原生白名单 | 部分 | `Android/remote/RemoteControlUrlPolicy.kt:10–23,81–102`、`Android/ui/RemoteControlApp.kt:815–866` 有 Debug 与导航检查。按 S3-4 回执复核 `Android/MainActivity.kt:65–118,137–140,158–185,201–209`、`Android/ui/RemoteControlApp.kt:600–624`：入口与当前位置分存，恢复按入口复核；无位置失败页不从 `entryUrl` 回填，显示错误后直接返回，不自动加载、不可重试。非法 `data` 不回退 `EXTRA_TEXT`，`ACTION_MAIN` 不选目标。`AndroidTest/ExampleInstrumentedTest.kt:78–96,266–319` 含连续两次保存恢复及 Intent 断言，未执行。`Android/remote/RemoteControlKeepAliveService.kt:74–83` 通知不携带 URL；正式包全入口、通知唤回与旋转交错仍缺真机证据。Web attach 屏障证据为 `W/main.tsx:281–286,454–461`；renderer service-port ACK 证据为 `D/renderer/src/main.tsx:310–327`，ACK 前复核 session 登记、pageHidden 和 SDK close state。 |
| T 终端 | 已实现 | `T/client.ts:143–162,211–266,283–322,383–411,441–484`、`T/controller.ts:53–81,239–243,271–301` 校验工作区与种类，明确 failed 不作 unknown，未知只查原键，重连保留只读屏障；`T/client.ts:376–395,429–452` 进一步接受以原 `commandId` 明确确认但缺少 `inputId` 的 failed ACK，并保持已知失败，不进入查证/unknown。 |

### Wave 3.6：C3-W2/W3 生命周期事件（待验）

`docs/specs/multi-surface-attach.md:118` → `W/platform/webAttachmentSession.ts:57–82`：定向代理在转交 restarted、lifecycle、exited 前，同时要求 `isCurrent()` 且事件 `workspaceKey` 与已绑定 route 一致。可选事件源缺席仍不注册；未增加连接槽、事件表或命令队列。不同工作区广播和旧 attachment 回调是两种拒收条件，不等同于所有交互手势都已验证。Android 仍缺真机证据；CLI 原有 ACK 与只读边界不因 Web 改动升级。

### C3 S3-4 收口增量（2026-12-27，历史快照）

- `packages/web/src/main.tsx:196–205,281–286,454–461`：定向 attach 不再要求页面 Root connect attempt signal 与 SDK attachment signal 相等；只有当前 attachment、controller `ready` 且 signal 未撤销时视为可交互，普通 Root 保留原 signal 检查；手动恢复策略不会被 offline 回调改回 automatic。
- `packages/web/src/platform/webAttachment.ts:153–180`、`packages/web/src/platform/webAttachmentSession.ts:97–103`：session route RPC 逐字核对路径、identity 与 `remoteSessionId`，拒绝 alias、缺 endpoint 和 trim 后改变 canonical key 的 identity。
- `apps/zcode-cli/packages/cli/src/terminal-attachment/client.ts:405–411,453–479`：失败 ACK 在 strict success schema 前按原 `commandId`/sessionId 复核；无 `inputId` 但明确 failed 的回执按已知业务失败封写，不查证为 unknown。
- `packages/desktop/src/renderer/src/main.tsx:310–327`：远端 service-port 登记后、ready ACK 前重新核对 store 中仍是同一 session、页面未隐藏且 SDK connection 未 closing/closed；失败则撤销登记并关闭连接，不发送 ACK。

静态审计未运行仓库脚本、测试、构建、类型检查、Lint、freshness 或安装依赖；未做 git mutation。Android 真机/正式包入口与通知恢复、Web/CLI 全手势写 RPC、跨端 replay frame 运行时交错仍未在本次范围内证实，不宣称已验证通过。

## 3. 命令准入（C5）

`Source` = `Z/sourceSessionWrites.ts`，`Admission` = `Z/sessionWriteAdmission.ts`，`Agent` = `Z/zcodeAgentService-implementation.ts`，`Routes` = `Z/zcodeAgentServiceRoutes.ts`，`Conversation` = `Z/zcodeAgentServiceConversation.ts`，`Inbox` = `V/commands/inbox.ts`，`Gateway` = `V/v4-gateway.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 同 owner 竞争 | 已实现 | `Source:75–115,128–174,184–197` 按物理 Agent 分表，同步预占，按原 signal、active 与 epoch 结算和清理。 |
| 2 唯一写入口 | 已实现 | `S/extensions/sessionControls.ts:165,218`、`S/app-control/execution.ts:270`、`Z/zcodeTaskIndexSyncer.ts:597`、`Z/zcodeTaskServiceAdapter.ts:435,1817,1875`、`D/host/sessionResidentAgentService.ts:427–429`、`Source:272–292` → `Agent:237–297`、`Admission:91–109,139–158` → `Conversation:256–273,392–431` → `Inbox:281–367`。 |
| 3 同键去重、改意图冲突 | 已实现 | `Inbox:123–149,306–316,381–393,439–452` 比较 requestIdentity，按会话隔离飞行与已结算记录；`Admission:32–50` 固定工作区。 |
| 4 丢 ACK | 已实现 | `Admission:139–158`、`Z/zcodeAgentServiceInteraction.ts:450–464`、`Inbox:622–667` 只查原键，错号、不可查不重投。 |
| 5 无 ID 创建一次性授权 | 已实现 | `Z/sessionCreationAdmission.ts:24–38,78–82`、`Source:216–230,272–283`、`Admission:80–91,109–123`、`Conversation:420–431` 一次消费并复核目标、预留和 ACK。 |
| 6 fork/selection child | 已实现 | `Routes:194–297`、`Conversation:395–420`、`Source:240–265`、`Admission:109–123` 绑定物理 client、父与 nonce，登记和结算不得复用异代子路由。 |
| 7 blocked 与相似 payload | 已实现 | `Admission:24–27,109–123`、`P/zcode-protocol-v4/command.ts:464–500`、`V/commands/handlers/fork-edit-retry.ts:185–232`、`Gateway:2936–2940` 按精确 kind 派生，阻止编辑回父且释放原 pin。 |
| 8 闸门期间换代 | 部分 | `Agent:247–289` 固定已有 Worker 与父路由，过 worktree 后校验；`Conversation:261–277,388–452` 在模型准备前后复核，冷启动允许首建，迟到 ACK 不清同号后继。下列三个复现未运行，尤其不能把保留子写权解读为旧观察流不受影响。 |
| 9 有界 CAS | 已实现 | `Z/zcodeV4HostCommand.ts:141–175`、`Admission:109–123`、`Inbox:293–316` 匹配 ACK 后仅 stale 用 revisionAtDecision。 |
| 10 不另建 accepted 权威 | 已实现 | `Inbox:281–367,439–479`、`Gateway:2920–2940`、`Admission:91–109` 由 Inbox 准入、网关结算，索引更新不是执行裁决。 |
| 11 旧 RPC 规范化屏障 | 部分 | `B/zcode-protocol/server.ts:264–269,294,701–766,1065–1070` 只规范化指定 legacy ID，登记、交接及删除等待后复核连接、原 record 与捕获的执行；换代 stop 返回空、close 返回未关闭。`B/zcode-protocol/server-operations.ts:3111–3133,3173–3200,3239–3260` 分别使用原执行取消、原 app 取消后台、按草稿状态转生命周期关闭；不另做 accepted。`Gateway:3094–3097`、`Inbox:428–452` 承接旧写。resume 与关闭排空、迟到回执的组合未全证。 |
| 12 blocked 与未决输入 | 部分 | `V/commands/handlers/fork-edit-retry.ts:185–232`、`Gateway:759,2936–2949` 分离 blocked 解 pin 与取消。`V/commands/handlers/selection-side-session.ts:79–90,118–139` 核对命令、队列项、客户端等，但未独立比较 `intent.order.admissionSeq`；替代 Host 单独错序的路径未封住。生产 `B/zcode-protocol/v4-bridge.ts:1049,1073` 取同一 admission 序号，不能据此判定生产已发生错序。封写后迟到 pending 不重建投影仍未逐条证齐。 |

### Wave 3.6：C5-8 三条复现（待验）

- **Source 断开或换代。** `Source:25–33,143–146,280–311` 的 guard 是对象字面量的自有可枚举 Symbol 方法，闭包读取原 signal、epoch。`Admission:50–54,99–104` 用对象展开保留它，`Agent:262–272,286` 创建时展开、普通写直传。`Conversation:268,404,420` 在准备前和真正投递前检查；只发 envelope，不串行化回调，也不增加 accepted 表。
- **同号父路由重建。** `Routes:99–108,261–282` 登记的是 map 中的 `parent`；`Z/sessionChildBinding.ts:45–53,81–98,117–119` 直接赋给 `target`，未复制。`Routes:208–242` 在复用同一 flight 前比较对象，返回后再验原登记；地址相同的后继父对象不能借旧 nonce。
- **重复删除。** `Source:174–181,310–311`、`Conversation:439–453`、`D/host/sessionResidentAgentServiceFactory.ts:471–479` 仅本次 accepted 结算删除。`D/host/session-resident/owner-bridge.ts:611–645` 对 duplicate 不发 `session-deleted`，解封而不摘 owner 树。但 `:212–224,575–608` 在根 ACK 前可释放空闲子运行时，已释放者解封时通知 `runtime-released`；`Agent:380–409` 也会替换子地址对象。写权保留与子订阅继续有效是两件事。

## 4. 索引与增强（C8）

`Enhance` = `S/prompt-enhancer/promptEnhancerService.ts`，`Run` = `E/promptEnhancerRun.ts`，`Context` = `S/context/contextService-implementation.ts`，`Engines` = `S/context/contextServiceEngines.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 模型等待期间重开 | 已实现 | `Enhance:120–165,338–350` 在模型选择前固定 enablement，`Run:144–157` 在生成前重验，不借后继代。 |
| 2 异步关停与末帧 | 部分 | `Run:144–157,207,247–257` → `E/promptEnhancerEvidence.ts:117–126,371–373` → `Enhance:111–117,139–165`：末帧前已降为 unavailable 也仍批查。空数组先验原代再取首项，普通读取异常分类后也在返回前验原代；同代两者降级，换代抛 `prompt_enhance_index_authorization_changed`，断连直接抛出。`Enhance:333–350`、`Run:323–329,371–379` 由原 Run 发错误，不走 done 或模型重试。规格第 48 行两组挂起复现待验，外部资料、进度、直读、工具各自跨关停的组合尚未证齐。 |
| 3 建库中、部分、空和普通故障 | 已实现 | `Enhance:147–182` 禁止启动索引，`E/promptEnhancerTools.ts:39–53` 分类，`Run:102–118,277` 传状态和元数据。 |
| 4 错身份、断连 | 已实现 | `Enhance:97–117,166–182,333–350`、`Run:144–157,247–257` 校验身份及端点，失权不继续交付旧证据。 |
| 5 有界正文与截断 | 已实现 | `Enhance:197–240,304` 以同一 readTextFile 的 offset、bytesRead、totalBytes 与 truncated 判定前缀。 |
| 6 删除排空时启用新代 | 已实现 | `Context:316–349` 在排队前读取目标，`Context:189–219`、`Engines:275–320,396–401` 撤权并等 retired 借用，`E/indexRegistry.ts:214–235,262–285` 锁内再验目标与 enabled；有新代则拒绝，不执行目录删除和旧零值发布。 |
| 7 末帧分发时取消、同号重开 | 已实现 | `Run:292–330,335–390` 每帧冻结订阅代，分发 `delta/progress` 前核对原 Run；终态先排入原投递序列，旧回调不能取消后继。`E/CONTRACT.md:42–46` 与既有 `prompt-enhancer-v2.test.ts:1295–1354` 要求一致。此行是新增验收项，不是新运行时行为，也不替代场景 2 的全链路验证。 |

## 5. Source 与重连（C9）

`Transport` = `packages/server/src/source-server/transportAdapter.ts`，`Manager` = `D/host/sourceServerConnectionManager.ts`，`Registry` = `D/host/windowRemoteConnectionRegistry.ts`，`Remote` = `D/main/desktopRemoteSessions.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 同 target 后开替换挂起连接 | 已实现 | `Transport:267–324,343–366,718–765,792–825` 分 target 持 lease，在开流及异步返回后复核 ingress。 |
| 2 三类后端传输中断 | 部分 | `Transport:380–430,587,657`、`Manager:659–683` 绑定物理连接、进度和上传；SSH/WSL/Docker 分别在解析、开流、首块断开时旧等待者仅失败一次未全证。 |
| 3 server-info 为空或冲突 | 已实现 | `Transport:343–366`、`Manager:1519–1569,1705–1724` 按认证返回的 serverId 核对后才发布。 |
| 4 A→B 旧回调 | 部分 | `Registry:584–755,1920`、`Remote:313–362,466–500,961–975`、`Manager:662–683` 有代与 attachment 复核。`D/main/providerProvisioningEnvironmentCoordinator.ts:75–95,128–145,178–221` 的 dispose、异步成功和失败都比较登记对象，不仅比较登记号。首连交接的静态证据见下，旧传输、各 attachment 和 provisioning 全回调交错仍待验。 |
| 5 Desktop ACK、手机补帧、单 workspace 失败 | 部分 | `Registry:940–1045,1728`、`Manager:1655–1724`、`Remote:492–534`、`W/main.tsx:358–424` 有 sibling 和投影分界，故不再判缺失；手机可重放水位、桌面 ACK 和失败项独立重试未形成完整交错证明。 |
| 6 同路径、不同 Source/workspace/profile | 部分 | `Transport:267–324`、`Manager:513–557,1705–1724`、`Source:128–145` 分别隔离 target、物理 Source 与会话；不同 Profile 同 Source 复用时逻辑会话和 lease 的全链隔离未证齐。 |

**Wave 3.6 C9-4（规格第 88–89 行，待验）。** 只做登记 CAS 时，尾随触发可覆盖 `lane.trigger`，让接任者按普通变更吞掉首连错误。现有 drain 在局部保存 `onlineGeneration`，不另建同步队列或另一份完成水位。

```text
A 首连挂起 → 同号 B 登记，共用 initialSync → requestAll / retry 记录尾随代
  → 旧 A dispose、成功或失败均不能替 B 记账 → B 先执行原首连代
    ├─ 失败 → 原 initialSync 拒绝，Remote 不发桌面端口；显式 retry 可另行完成请求代
    └─ 成功 → 清局部首连代，推进同一 lane → 执行最新尾随代，普通失败只记结果
```

## 6. 跨窗口接管（C10）

`Bus` = `D/main/taskRealtimeBus/bus.ts`，`Owner` = `D/host/session-resident/owner-bridge.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 一个 owner、一个只读 | 已实现 | `Subs:29–217,282–360,363–546`、`D/host/sessionResidentAgentService.ts:190–207,427–429`、`U/v4/SessionPane.tsx:708,4211–4221` 独立只读流，重连不授写。 |
| 2 忙拒绝、下次重新查询 | 已实现 | `Routing:430–653`、`Bus:298–326,378–405`、`U/hooks/useZCodeAgentService.ts:109–140,165–168`；比较 state 和 ownerBusy，重新查权仍只读可清旧提示，不改变 lease。 |
| 3 detached owner 树释放 | 已实现 | `Owner:543–596,686–690` 先封树释放并排空，`Routing:430–653` 复核旧写代后签发新 lease。 |
| 4 握手中两端退出 | 已实现 | `Subs:170–360,363–546,679–689`、`Routing:430–653` 摘 pending 并复查原对象和写租约，迟到结果不改同号后继。 |
| 5 重挂保留 Host | 已实现 | `Hub:244–303` 检查占用和交接，仅更新窗口绑定，不复制 Runtime 或写代。 |
| 6 远端换代 | 部分 | `Registry:584–755`、`Remote:313–362,492–534,961–975` 有旧回调屏障；失败提示到渲染端不伪造停止尚未逐路证齐。 |
| 7 后台 run 保活 | 部分 | `Hub:307,391–409`、`Routing:515–523`、`Bus:208,298–326,378–405,480,539–560,610–611` 有 run 路由和原件释放；所有后台终态到最终回收链未闭合。 |
| 8 静态清理与导入导出 | 部分 | `Hub:47–128,465–535`、`Routing:71–110`、`Owner:543–596`、`Bus:378–405` 支持 owner/lease 分工；拆分文件局部检索不等于全目标文件占位、冲突、导入和导出穷举。 |

## 7. 外部 API 控制面

本节省略 `X/` 前缀，含规格 111、124、136、186–207 行补充合同。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 先握手、错误帧和标准输出 | 已实现 | `stdio.ts:47–69,98–196`、`http.ts:321–381`、`dispatcher.ts:98–136,189–213` 分流握手与请求；maxLineBytes 已验正安全整数。 |
| 2 loopback、Bearer、替换和过期 | 已实现 | `http.ts:40–48,248–258`、`auth.ts:24`、`connections.ts:139–176` 绑定 lifetime，删除、替换与到期撤销旧连接。 |
| 3 同 clientId 两连接 | 已实现 | `connections.ts:47–96`、`Source:80–115,128–174` 使用独立连接 signal，不按声明 clientId 分享写权。 |
| 4 HTTP、stdio、可信 relay | 部分 | `dispatcher.ts:189–266`、`handlers.ts:432–489` 统一调用 Agent；未独立证实所有可信 relay 都注入同一物理 Agent。 |
| 5 queue/input/approval/session | 已实现 | `handlers.ts:473–503,527–560,691,742–784,866` → `Source:272–292` → `Inbox:281–367`，未另设 accepted 表。 |
| 6 复投和未知查询 | 已实现 | `handlers.ts:337–409,705–718`、`Inbox:439–452,622–667`、`T/client.ts:383–411,441–467` 只按原键查询一次，业务 failed 不作未知。 |
| 7 abort 与迟到 ACK | 已实现 | `connections.ts:139–176`、`Source:82–103,159–197,272–292` 区分 active 和 committed，只清本代，已进入操作按原结果收尾；关闭 scope 的对外失败不重写 Agent 结算。 |
| 8 目标原值和授权 | 已实现 | `dispatcher.ts:161–181,251–266` 先验原值后解析；`handlers.ts:134–164,612–624`、`connections.ts:8–17,78–96` 复核 cwd、identity、端点、会话和 existing-only。只有 identity 时按本地候选授权，不借同路径远端绑定；远端句柄不能缺 identity。 |
| 9 连续事件 | 已实现 | `subscriptions.ts:71–97,121–170,256–271,368–371` 基于 readSessionEvents，错 session、seq 或 epoch 拒绝，不合成补帧；`turn.started` 共用投影，隐藏 model-only 正文，只保留可供 stop 使用的合法原执行号。 |
| 10 订阅背压 | 已实现 | `subscriptions.ts:490–531,551–554,584–641,671–684`、`http.ts:391–443` 按连接串行 poll，等待 sink，再推进游标并按上限或关闭收尾。 |
| 11 能力交集 | 已实现 | `dispatcher.ts:48,98–136,213–286`、`handlers.ts:439–455` 握手冻结与逐请求 handler/能力复查并存。 |
| 12 ACK 与派生绑定 | 部分 | `handlers.ts:337–384,473–503,713–718` 直接回执和查账均核验交互裁决的握手身份，排除模式切换，只有直接回执可比较原选项；`Admission:109–123`、`Routes:194–252` 核验目标、命令和 child。所有 interaction/child 与 clientId 错配组合未逐项证实。 |

## 8. 会话执行恢复

以下文件在 `K/runtime/methods/`：`R` = `resume-recovery.ts`，`C` = `resume-recovery-checkpoint.ts`，`H` = `recovery/resume.ts`。恢复是水化与对账，`executionResumed: false` 不是执行成功凭据。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 只读工具候选 | 已实现 | `R:104–123,381–393`、`C:195–209`、`H:250–289` 校验只读、原输入与已验证边界，只输出候选，不调用模型或工具。 |
| 2 重复调用号、输入及声明位置 | 部分 | `R:70–83,104–123` 遇到工具、位置、输入冲突才将声明记空；同号且字段完全相同仍进入 selectToolPartsForHistory，不能由此证明所有重复号一律进入 unknown。 |
| 3 provider-native 同号 | 已实现 | `R:67–69,83–87,110–119` 分离本地与 provider 回执。 |
| 4 usage 完成缺唯一回执 | 已实现 | `C:129–139,178–186` 仅唯一完成或错误结果可对账，缺证据保留未知。 |
| 5 用户输入缺 promotion | 已实现 | `R:423–457,473–514` 按原行和序号 CAS，未知保留并再次读取，不重发。 |
| 6 后台缺回执 | 已实现 | `R:458–464,495–505` 仅旧后台通知 discarded/session_resumed，非 admitted 不重复结算。 |
| 7 遗留审批 | 已实现 | `R:216–219`、`C:99–105,189–196` 只投影待确认，不恢复旧 waiter。 |
| 8 todo/target 不可读 | 已实现 | `H:233–243`、`recovery/context.ts:6–52` 两者独立默认 unavailable，读取异常不阻断历史。 |
| 9 checkpoint 无效、过期或缺失 | 已实现 | `C:79–92,133–139,196–204` 区分 notRead、missing、invalid、stale 和 verified，仅有真实证据才生成候选。 |
| 10 恢复事件发布失败 | 已实现 | `H:267–294` 先发布再 finishRecovery；`R:157` 的清理不提前发生。 |
| 11 warm/history-only | 已实现 | `H:50–81,143–151,211–214,277–278`、`R:50` 仅冷恢复 owner 取得 opening，缺 opening 时不分类中断。 |
| 12 unknown 全局阻断 | 已实现 | `C:185–204` 未知使 requiresConfirmation 为真，并截断候选生成。 |
| 13 historyFirst 失败与 READY | 已实现 | `Gateway:794–818,846–869` 失败不重启，捕获原 opening/ready，guard 拒绝新写；`Inbox:381–393,439–452` 另行回放原键。 |

## 9. 上下文经济性

本节省略 `K/`；`Usage` = `runtime/methods/turn-model-step-usage.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 缺 cache 字段 | 已实现 | `Usage:52–103` 区分未报告与实际 fingerprint，缺报不复用旧命中。 |
| 2 仅 cache 子集不算总量 | 部分 | `Usage:119,207–245`、`runtime/helpers/tool-result.ts:43–55`、`runtime/methods/compact.ts:297–338` 有分层，未穷尽各 provider 缺报进入 boundary 的转换。 |
| 3 损坏或未闭合工具对 | 已实现 | `runtime/helpers/compact-selection.ts:18–77,127–178,322–337`、`runtime/methods/compact.ts:200,445` 原始历史先扫描再投影。 |
| 4 持久化及替换失败 | 部分 | `runtime/methods/compact-active.ts:800`、`Usage:52` 定位 reset；所有部分写入及 replacement 异常均跳过该点未逐分支证实。 |
| 5 token/byte 双预算与预览（C7-5） | 已实现 | `tool/result-persistence-format.ts:26–42`、`tool/executor/result-serialization.ts:84–119,131–157,182–219,246–294`、`runtime/helpers/tool-result.ts:103–109,148–151` 区分非法值、显式零和 artifact 预览；`apps/zcode-cli/packages/core/tests/tool-result-over-budget.test.ts:457–518` 含 tool reference 与官方 CUA 超预算拒收用例。按 S3-4 回执复核 `docs/specs/context-economics.md:128`、`tool/result-persistence-format.ts:60–79`、`apps/zcode-cli/packages/core/tests/result-persistence-format.test.ts:7–21`：不足千的成本与预算按单 token 精度显示，40 token 为 `~0.04k`；格式化不改变预算判定。仅核对源码与断言，未执行测试。 |
| 6 前缀与最终 provider 投影 | 部分 | `context/builder.ts:285–294,429–459,504–505`、`runtime/methods/turn/model-step.ts:181`、`Usage:68–103` 有稳定段和最终归因入口；冷恢复、切模型、流式/非流式及压缩后快照未逐组合证齐。 |
| 7 Context Service 边界 | 已实现 | `Context:62–69,189–219,316–349,491–492`、`Engines:218–220,265–320,396–417,668–677` 管 watcher、索引授权和释放；prompt 指纹、观测与 reset 在上述 CLI 链，不把索引代作为第二份经济性状态。 |

## 10. Agent Team Runtime

`Tasks` = `K/runtime-task/registry.ts`，`Team` = `K/subagent/runtime-task-registry.ts`，`Runner` = `K/subagent/runner-implementation.ts`。以下 `runner-*.ts` 均在 `K/subagent/`。

| 组号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| AT01–06 父子登记、错父、冷恢复、seed、移除 | 部分 | `Tasks:674–706,826–855`、`Team:177–191,338–458,586–593`、`Runner:174–232`、`runner-foreground.ts:98–136` 登记与历史分离；V4 seed 和关闭移除全链未闭合。 |
| AT07–12 版本、冲突与恢复中替换 | 已实现 | `Tasks:344–389,522–576,674–688`、`Team:177–191,338–458,633` 检查原登记、作用域、版本与 member/child collision。 |
| AT13–18 waiter、park、回滚、stale patch | 部分 | `Tasks:706–768,808–855`、`Runner:338`、`runner-lifecycle.ts:551–579`、`runner-messages.ts:264–299` 按登记等待和回滚；非法时间、park/unpark 与同名换代的组合未证齐。 |
| AT19–20 owner close、硬退出 | 部分 | `K/runtime/agent-runtime.ts:405,507–529` → `K/runtime/methods/subagent.ts:126–129,183,820` → `Team:426–473` 复用 registry，先停 owner，再仅将仍属原登记的活跃残留标 lost。`Tasks:680`、`Runner:70,440–485` 在首次 close 保存任务、执行号和登记 token；重试不重新枚举，同号换登记不再进 stopTask。真实 Runner 的释放失败进入 `AggregateError`；Team 另有成员清理错时才再聚合，首项保留 owner 的原拒绝值（含 `undefined`）。`apps/zcode-cli/packages/core/tests/agent-team.test.ts:869–970` 已补同号（含同 executionId）替换、聚合错误、拒绝值与历史恢复的静态断言；尚未运行，硬退出与重试交错仍待验，不能据候选文件认定通过。 |
| AT21–22 同步重入、迟到终态和 Windows 冷恢复 | 部分 | `Tasks:768–826,855–889`、`runner-settlement.ts:39–58,360–378,518–566`、`Team:338–458` 有发布与原件复核；Windows 冷恢复和同步重入交错未完全串证。 |
| AT23–24 声明版本、冲突、依赖与回滚 | 已实现 | `Team:95–107,204–241`、`Tasks:365–421`、`runner-lifecycle.ts:551–579`、`runner-messages.ts:277–299` 按执行代和版本更新文件/依赖，Windows 折叠大小写，准备失败回滚原件。 |

**AT19 回归取证点（Wave 3.6，非运行结果）。** `apps/zcode-cli/packages/core/tests/agent-team.test.ts:914–938` 现在按真实 Runner 语义先捕获外层 `AggregateError`，严格检查其中唯一的 `ownerFailure`，并把后继替换改为同一 `executionId` 以验证登记 token 保护；这些断言尚未运行，不能写成通过。

补充边界：`Tasks:855–889` 与 `Runner:338` 是等待入口；`K/runtime/file-touch/index.ts:81–95,260`、`K/runtime/file-touch/exchange.ts:60–94,164` 是实际触碰与跨进程交换，不把 WorkClaim 当第二份实际冲突索引。通知格式不是终态提交的独立证明。

## 11. 共享线协议校验

`Wire` = `P/zcode-protocol/external-api.ts`，`Legacy` = `P/zcode-protocol/index.ts`。shared 只验证单条消息，不裁决跨请求写权。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 内部恢复事件（第 7 行） | 已实现 | `apps/zcode-cli/packages/contracts/src/events/session.events.ts:211–249`、`H:3,267–289`、`C:79–92,185–189` 使用类型投影，缺锚不补造；`B/zcode-protocol/session-mapper.ts:401–443`、`Legacy:1487–1500` 白名单映射，兼容无 recovery 旧事件。 |
| 1 v1/v2 与能力 | 已实现 | `Wire:8–38,111–136,201–262,284` 只列六组，v1 排除 sessions.write、v2 取交集并支持扩展；`X/dispatcher.ts:98–136`、`T/client.ts:208–231` 校验握手。 |
| 2 原值 ID、stop、创建与订阅上下限 | 已实现 | `P/zcode-protocol-v4/core.ts:11–18`、`Wire:78–83,272–304,319–381,398–426,517–559,594–628` 区分 ID 和正文，保留 stop 执行号、创建成功会话号及订阅生效边界。 |
| 3 派生绑定 | 已实现 | `P/zcode-protocol-v4/command.ts:411–477,482–500` 校验父、命令种类、对象自有 replacementKind 与 CAS，未借 schema 授权。 |
| 4 只读 lease 与私有路由 | 已实现 | `P/session-resident/index.ts:29–47,168–211,232–258,286–341,361–373,484–519,535–557` 共用严格解码，区分初订阅和 resync，复核只读方法、目标及 candidate 帧。 |
| 5 run lease 与远端 Hook | 已实现 | `P/task-realtime-core.ts:124–132,221,307–311,373`、`Bus:298–326,374–405,480,539–560` 检查 workspace key、run/trace、Hook 身份与原 Host 对象。 |
| 6 Source 描述符与端口 | 部分 | `P/validation.ts:813–852,883–886`、`P/source-server/contracts.ts:347–357`、`Remote:313–362,492–534` 校验新句柄、代以及实际 attachment；首连可省 workspace 与绑定后强制要求的全部消息形状未核完。 |
| 7 导出与扩展兼容 | 已实现 | `Legacy:143–145,227–251`、`P/zcode-protocol-v4/core.ts:8`、`P/zcode-protocol-v4/toolDisplay.ts:10,144` 同源版本和 display schema，Map 隔离原型名；`X/types.ts:47–62,86–92` 仍使用 shape、extend、omit 和 safeExtend。 |

## Wave 3.6 跨范围复核（2026-12-28）

下表的浏览器路径相对 `packages/ui/test/browser/manual-review/pending/`。**候选已落盘，运行待验**；夹具控制回包时序，不充当生产状态所有者。

| 方向 | 规格、实现和回归证据 | 未证边界 |
| --- | --- | --- |
| RMD01–03 | [远端模型发现](../model-provider-remote-model-discovery.md) 第 100–109 行；`remote-model-discovery.fixture.tsx:12–26,45–89` 挂真实 `InlineEditableProviderCard`，手动放行发现、写入与 Host View 发布。`remote-model-picker.test.mjs:138–261` 断言取消后迟到成败、B 前后交错、31 → 30 → 29、批量失败后排除已发布项，以及切卡和撤回入口。选择仍由 `U/settings/model-provider-section/ProviderCardSections.tsx` 按当前成员计算。 | 独立 Picker 展示不能证明卡片换代；夹具不覆盖真实上游、落库或授权。 |
| MCP | [工具目录缓存](../mcp-async-tool-catalog-cache.md) 第 110–120 行；`U/store/mcpStore.ts:287–323,485–545,570–594` 同绑定共享读取，换绑摘旧 Promise、清投影并作废状态代；`U/settings/McpSettingsSection.tsx:745–775,874–908,1303–1350` 在换目标时撤旧操作，按当前目标提交信任。`mcp-directory-refresh.fixture.tsx:40–81` 挂真实设置页和同一 store；`mcp-directory-refresh.test.mjs:104–229` 含首载合并、A→B→A、同键换服务、重读失败再试、撤信任后只查状态、撤旧审核与卸载。 | 首载按钮隐藏时验证的是并发读取，不是点击。Host 仍决定信任，设置行只显示快照；未证明真实服务、OAuth 轮询或运行中会话权限变化。 |
| S3-3 退役核对 | `f3748728` 从 `packages/server/src/source-server/sourceServerAuthority.ts` 删除 `assertSourceServerAttachment`、`SourceServerGenerationGuard`，从 `U/v4/ConversationComposer.tsx` 删除 `SessionAccessNotice`。当前 `Transport:340–341` 复核 generation，`U/v4/SessionPane.tsx:74,4926` 经 `U/session-resident/index.ts:12–15` 消费 `SessionResidentAccessNotice`。 | 三个旧符号不恢复，不另建代际表或通知入口。`Z/zcodeAgent.ts` 清理资源类型导入是另一件事，不等于删除 shared 类型。 |

**边界结论。** 在本轮核对的链路中，Source 与 resident 管写权，CLI Inbox 裁决 accepted，Context Service 管索引授权，Desktop 既有 lane 结算同步，Team 复用任务登记。局部 guard、首连代、关闭目标快照和 UI 请求标识只做失效判断，不是第二份业务事实。C5-8、C8-2、C9-4 的增补是可重复场景描述，不是运行回执。未做本地执行、浏览器回放或真机验收；CLI 与 Verify 的终态均不得从本报告推断。

## Wave 3.5 跨范围复核（2026-12-28，历史快照）

- **权限与工具目录。** `docs/mcp-async-tool-catalog-cache.md:100–113` → `U/settings/McpSettingsSection.tsx:728–755,850–896`：点击时用唯一的 `mcpStore` 绑定并读取；排队、回包和收尾都核对当前操作。旧 A 不能在 B 中再发校验或重置按钮。`U/store/mcpStore.ts:298–312,355–384` 同键合并读取的服务换代、权限收窄后的实时可见性与 A→B→A 仍需运行验证。
- **Provider。** `docs/model-provider-remote-model-discovery.md` RMD01–03 → `U/settings/model-provider-section/ProviderCardSections.tsx:584–770`：预览关闭、离开或入口撤回后旧回执失效；候选可选性来自最新模型成员，拉取与导入互斥，写入仍走原入口。未执行交互用例，不据此宣称全部 Provider 能力一致。
- **导出。** `assertSourceServerAttachment`、`SourceServerGenerationGuard` 和 `SessionAccessNotice` 已退役。现有 `packages/server/src/source-server/transportAdapter.ts` 消费 generation 校验，`U/v4/SessionPane.tsx` 经 `U/session-resident/index.ts` 使用 `SessionResidentAccessNotice`，不新增兼容入口。
- **保留项。** C5 旧 RPC 与封写、C9 多端恢复、C10 跨窗口换代未获新的完整交错证据。Owner、执行登记、补帧与命令准入继续走各自原有路径；仅基于静态抽核，不推断运行结果。

## 跨范围与保留结论

- **模型目录回执不另计场景。** `docs/ui/chat-model-select-menu.md:37–41` 与 `U/hooks/useModelSelectionView.ts:118–152,165–186,212–226` 对照：Host 发布目录 → 当前订阅检查代与 revision → 无选择输入时推进 requestId 并提交目录，有输入时按原选择重读。被取代的旧请求成功或失败均返回 `superseded`；低版本事件不触发重读。未运行交互验收，权限及工具目录其余路径未全部复核。
- **自动更新不属这 11 个专题。** `docs/specs/cross-platform-packaging.md:133–145,242` 仅约定本地更新元数据；`docs/desktop/post-update-release-notes.md:3,19` 已注明旧 updater 和验证入口退役。`packages/desktop/src/main/pluginSandbox/session.ts:18` 注释仍提 auto-updater，不能当作当前存在更新客户端的证据。不恢复旧模块，不计作专题缺失。
- 保留旧路线图 `docs/specs/desktop-agent-evolution.md:76–148` 的边界：窗口、Web、终端等是入口，不是第二份执行权威；Hub/Source 负责归属与代，CLI Inbox 负责 accepted。**并行模型永久失败后逐 ask 取消、单次 node-settled 到 run-settled 的完整时序仍未证实**，不将 Team 的任务登记或通知格式当作该链的完成证据。
- `workspaceIdentity?.trim() || workspacePath` 是身份键，不能代替真实 cwd；remoteSessionId、物理连接、Source 身份和写权不可互换。C8 删除、C9 多端、C10 静态审计分别保留已实现、部分、部分。仍需跟进 C1 启退交错、C5 封写与旧 RPC、C9 多端恢复、Team 关闭和恢复重复号语义。
- **审计边界：** S4-3 仅写本报告；S3-4 的 Android 连续恢复与小预算显示按当前源码和断言记录，没有执行用例。拆分文件及报告的局部检索未见冲突标记、常见占位或本次审阅产生的仓库临时文件，不代表全树审计。未运行仓库脚本、门禁、freshness、测试、构建、类型检查、Lint、应用或数据库，未安装依赖、未写 Git。Wave 3.2 记录的 Verify `52111392357` 失败只属历史证据；未取得覆盖本工作树的 Verify 结论，不能宣称工程或运行时验证通过。
