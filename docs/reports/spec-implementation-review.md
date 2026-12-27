# S4-3 规格与实现对照复核（Wave 3.2）

复核时点：2026-12-27 20:29:53 +08:00（最后一次只读取证，开始于 20:22:37）。基线为 `0c590328` 加当时未提交的 S1–S3 工作树，不等同于该提交自身。只写本报告。未运行仓库脚本、门禁、freshness、测试、构建、类型检查、Lint、应用或数据库，未安装依赖、未写 Git。**静态已实现不等于 Verify、E2E 或真机通过。**

## 口径与统计

按 `git log --name-status` 的新增记录取集：`b2a84530` 新增 10 个专题（另有 README 索引），`0c590328` 新增 `agent-team-runtime.md`。前轮误计的 `desktop-agent-evolution.md` 是已有路线图，保留其有效边界说明，不进分母。补入 `shared-wire-validation.md`。范围为 `docs/specs/` 下这 11 个文件的当前内容，不把相邻旧规格、退役功能或重复的补充合同另算。

| 规格（含验收行号） | 场景 | 已实现 | 部分 | 缺失 |
| --- | ---: | ---: | ---: | ---: |
| local-central-service.md:51–56 | 6 | 1 | 5 | 0 |
| multi-surface-attach.md:33–37,58–62 | 5 | 3 | 2 | 0 |
| command-admission.md:185–199 | 12 | 9 | 3 | 0 |
| indexing-enhancer-v3.md:46–51 | 6 | 5 | 1 | 0 |
| source-authority-reconnect.md:84–89 | 6 | 2 | 4 | 0 |
| cross-window-takeover.md:137–143,144 | 8 | 5 | 3 | 0 |
| external-api-control-plane.md:167–178 | 12 | 10 | 2 | 0 |
| session-execution-recovery.md:144–156 | 13 | 12 | 1 | 0 |
| context-economics.md:161–167 | 7 | 4 | 3 | 0 |
| agent-team-runtime.md:147–152 | 6 | 2 | 4 | 0 |
| shared-wire-validation.md:7,26–32 | 8 | 7 | 1 | 0 |
| **合计** | **89** | **60** | **29** | **0** |

按规格实际列出的验收行计数：Team 将 AT01–24 合写为六组，没有人为拆分编号；共享 wire 单列内部恢复事件一条和七条可重复验收。若仅计后者七条，则总数 88，已实现 59、部分 29、缺失 0。C3 两张表按同 ID 合并；补充合同落实到原行。**已实现**指主要判定分支可静态对应；**部分**指已有实现但仍有具体子条件或跨端链未证实，不直接认定为缺陷；**缺失**指场景没有实现入口。零缺失不说明所有子条件均满足。

下表行号均为上述工作树的 1 起始行。路径前缀：`D` = `packages/desktop/src`，`S` = `packages/services/src`，`Z` = `S/zcode-agent`，`W` = `packages/web/src`，`U` = `packages/ui/src`，`X` = `packages/server/src/external-api`，`P` = `packages/shared/src`，`E` = `packages/context-engine/src`，`K` = `apps/zcode-cli/packages/core/src`，`B` = `apps/zcode-cli/packages/bootstrap/src`，`V` = `B/zcode-protocol-v4`，`T` = `apps/zcode-cli/packages/cli/src/terminal-attachment`。相同目录中重复出现的文件可沿用本节别名。

## 1. 本地中央执行服务（C1）

`Hub` = `D/main/sessionResidentHub-implementation.ts`；`Root` = `D/main/localExecutionProcess.ts`；`Central` = `S/localRuntimeComposition/centralService.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 双窗冷开、空库、重复组装 | 部分 | `Root:19–42`、`Hub:182–197`、`Central:33–36,73–117`、`S/localRuntimeComposition.ts:77–122` 先登记单根再等待启动；两窗同时阻塞读库时均不早就绪且握手零 Worker 未完整串证。 |
| 2 单 Worker、只读与管理面 | 部分 | `Central:144–152`、`S/node.ts:1827–1843,2065–2072`、`D/host/sessionResidentAgentService.ts:385–429` 分隔 spawn 和写权；重挂期间管理面插件、MCP 可用性未逐项闭合。 |
| 3 首读前断开、退出、探测期间进出工作 | 部分 | `S/localRuntimeComposition/windowSurface.ts:20–40` 连接后复查；`Central:81–117`、`S/node.ts:1827,2674–2694` 有存活和关闭屏障；尚不足以证明所有异常均回收扫描与传输且探测必失效。 |
| 4 项目库/worktree 等待中关闭 | 已实现 | `S/node.ts:1829–1843,1856–1879,2674–2694`、`Central:125–143`：闸门与预留提交前复核原服务，已进入操作由 runWhileOpen 和关闭屏障收尾。 |
| 5 最后一窗、重开与显式退出 | 部分 | `Hub:182–197,385–448`、`Root:19–42`、`D/main/desktopHostProcess.ts:912–953` 保留/重用根并拒绝 closing；未串完真实 exit、审批排空及独立 Server/远端隔离。 |
| 6 接线、InitLocal 和 A 窗交付失败 | 部分 | `Root:36–70`、`D/main/desktopHostProcess.ts:899–953,976–993`、`Hub:192–239` 有注册、端口关闭与路由边界；延迟 exit 禁止再 fork、serve 已送达后只撤 A 且 B 继续的完整异常路径未确认。 |

## 2. 多端挂接（C3）

`Web` = `W/platform/webAttachment.ts`，`Android` = `packages/android/app/src/main/java/com/example/zcode_mobile`。覆盖规格 82–95 行的原值与入口收口。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| W1 冷挂接 | 已实现 | `W/session-attach/index.ts:17–50`、`W/main.tsx:88–91` 拒非根、未知参数和非法目标；`Web:49–97,394–427` 按原值匹配，单次 existing-only 定向读取；`T/controller.ts:53–81` 固定目标。 |
| W2 观察、拒写仍可读 | 部分 | `W/platform/webAttachmentSession.ts:40–102`、`Web:151–215,256–274,424–434`、`U/v4/SessionPane.tsx:708,4156–4221,4747–4753`、`T/client.ts:404–447` 有代理和写守卫；旧对话框、拖放、审批等所有手势零写尚未逐路证实。 |
| W3 断线、缺口与旧 ACK | 已实现 | `packages/client/src/session-attach/controller.ts:60–134,157`、`W/main.tsx:358–424,485`、`Web:151–215` 绑定当前代；`T/client.ts:297–365,453–484`、`T/controller.ts:271–301` 重建游标与连接，不补造 epoch、不重送原输入。 |
| A 原生白名单 | 部分 | `Android/remote/RemoteControlUrlPolicy.kt:10–23,81–102`、`Android/MainActivity.kt:59–67,96,144,221–224`、`Android/ui/RemoteControlApp.kt:815–866` 有 Debug 与导航检查；旋转、恢复、通知和正式包所有入口均拒绝的链未穷尽。 |
| T 终端 | 已实现 | `T/client.ts:143–162,211–266,283–322,383–411,441–484`、`T/controller.ts:53–81,239–243,271–301` 校验工作区与种类，明确 failed 不作 unknown，未知只查原键，重连保留只读屏障。 |

## 3. 命令准入（C5）

`Source` = `Z/sourceSessionWrites.ts`，`Admission` = `Z/sessionWriteAdmission.ts`，`Agent` = `Z/zcodeAgentService-implementation.ts`，`Inbox` = `V/commands/inbox.ts`，`Gateway` = `V/v4-gateway.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 同 owner 竞争 | 已实现 | `Source:75–115,128–174,184–197` 按物理 Agent 分表，同步预占，按原 signal、active 与 epoch 结算和清理。 |
| 2 唯一写入口 | 已实现 | `S/extensions/sessionControls.ts:165,218`、`S/app-control/execution.ts:270`、`Z/zcodeTaskIndexSyncer.ts:597`、`Z/zcodeTaskServiceAdapter.ts:435,1817,1875`、`D/host/sessionResidentAgentService.ts:427–429`、`Source:272–292` → `Admission:91–109,139–158`、`Agent:5928` → `Inbox:281–367`。 |
| 3 同键去重、改意图冲突 | 已实现 | `Inbox:123–149,306–316,381–393,439–452` 比较 requestIdentity，按会话隔离飞行与已结算记录；`Admission:32–50` 固定工作区。 |
| 4 丢 ACK | 已实现 | `Admission:139–158`、`Agent:5452–5453`、`Inbox:622–667` 只查原键，错号、不可查不重投。 |
| 5 无 ID 创建一次性授权 | 已实现 | `Z/sessionCreationAdmission.ts:24–38,78–82`、`Source:216–230,272–283`、`Admission:80–91,109–123` 一次消费并复核目标、预留和 ACK。 |
| 6 fork/selection child | 已实现 | `Agent:1697–1829,6076`、`Source:240–265`、`Admission:109–123` 绑定物理 client、父与 nonce，登记和结算不得复用异代子路由。 |
| 7 blocked 与相似 payload | 已实现 | `Admission:24–27,109–123`、`P/zcode-protocol-v4/command.ts:464–500`、`V/commands/handlers/fork-edit-retry.ts:185–232`、`Gateway:2936–2940` 按精确 kind 派生，阻止编辑回父且释放原 pin。 |
| 8 闸门期间换代 | 部分 | `Source:159–197,415–464`、`Agent:914–977,5928–6076`、`S/node.ts:1839–1843` 检查代及路由；Worker 重启、父路由替换与迟到清理所有交错尚未逐分支闭合。 |
| 9 有界 CAS | 已实现 | `Z/zcodeV4HostCommand.ts:141–175`、`Admission:109–123`、`Inbox:293–316` 匹配 ACK 后仅 stale 用 revisionAtDecision。 |
| 10 不另建 accepted 权威 | 已实现 | `Inbox:281–367,439–479`、`Gateway:2920–2940`、`Admission:91–109` 由 Inbox 准入、网关结算，索引更新不是执行裁决。 |
| 11 旧 RPC 规范化屏障 | 部分 | `B/zcode-protocol/server.ts:719–821`、`Gateway:3094–3097`、`Inbox:428–452` 有 legacy 交接；空白 ID 的 stop、close、后台取消在等待换代后的全部实例复核未证齐。 |
| 12 blocked 与未决输入 | 部分 | `V/commands/handlers/fork-edit-retry.ts:185–232`、`V/commands/handlers/selection-side-session.ts:84–122`、`Gateway:759,2936–2949` 分离 blocked 解 pin 与取消；序号错配、封写后迟到 pending 不重建投影未逐条闭合。 |

## 4. 索引与增强（C8）

`Enhance` = `S/prompt-enhancer/promptEnhancerService.ts`，`Run` = `E/promptEnhancerRun.ts`，`Context` = `S/context/contextService-implementation.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 模型等待期间重开 | 已实现 | `Enhance:125–173` 保存最初 enablement 并在读取前后复核；`Run:144–157` 不借后继代。 |
| 2 异步关停与末帧 | 部分 | `Run:144–157,207,247–257,277` 有反复校验与终态；末帧监听器同步重入后所有回调不重发尚未串证。 |
| 3 建库中、部分、空和普通故障 | 已实现 | `Enhance:149–173` 禁止启动索引，`E/promptEnhancerTools.ts:39–53` 分类，`Run:102–118,277` 传状态和元数据。 |
| 4 错身份、断连 | 已实现 | `Enhance:125–173,327–349`、`Run:144–157,247–257` 校验身份及端点，失权不继续交付旧证据。 |
| 5 有界正文与截断 | 已实现 | `Enhance:197–240,304` 以同一 readTextFile 的 offset、bytesRead、totalBytes 与 truncated 判定前缀。 |
| 6 删除排空时启用新代 | 已实现 | **纠正前轮缺失**：`Context:907–938` 在排队前读取目标，`Context:761–790` 撤权并等 retired 借用，`E/indexRegistry.ts:214–235,262–285` 锁内再验目标与 enabled；有新代则拒绝，不执行目录删除和旧零值发布。 |

## 5. Source 与重连（C9）

`Transport` = `packages/server/src/source-server/transportAdapter.ts`，`Manager` = `D/host/sourceServerConnectionManager.ts`，`Registry` = `D/host/windowRemoteConnectionRegistry.ts`，`Remote` = `D/main/desktopRemoteSessions.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 同 target 后开替换挂起连接 | 已实现 | `Transport:267–324,343–366,718–765,792–825` 分 target 持 lease，在开流及异步返回后复核 ingress。 |
| 2 三类后端传输中断 | 部分 | `Transport:380–430,587,657`、`Manager:659–683` 绑定物理连接、进度和上传；SSH/WSL/Docker 分别在解析、开流、首块断开时旧等待者仅失败一次未全证。 |
| 3 server-info 为空或冲突 | 已实现 | `Transport:343–366`、`Manager:1519–1569,1705–1724` 按认证返回的 serverId 核对后才发布。 |
| 4 A→B 旧回调 | 部分 | `Registry:584–755,1920`、`Remote:313–362,492–534,961–975`、`Manager:662–683` 有代与 attachment 复核；provisioning 全回调链尚待核对。 |
| 5 Desktop ACK、手机补帧、单 workspace 失败 | 部分 | `Registry:940–1045,1728`、`Manager:1655–1724`、`Remote:492–534`、`W/main.tsx:358–424` 有 sibling 和投影分界，故不再判缺失；手机可重放水位、桌面 ACK 和失败项独立重试未形成完整交错证明。 |
| 6 同路径、不同 Source/workspace/profile | 部分 | `Transport:267–324`、`Manager:513–557,1705–1724`、`Source:128–145` 分别隔离 target、物理 Source 与会话；不同 Profile 同 Source 复用时逻辑会话和 lease 的全链隔离未证齐。 |

## 6. 跨窗口接管（C10）

`Bus` = `D/main/taskRealtimeBus/bus.ts`，`Owner` = `D/host/session-resident/owner-bridge.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 一个 owner、一个只读 | 已实现 | `Hub:806–883,883–954`、`D/host/sessionResidentAgentService.ts:190–207,427–429`、`U/v4/SessionPane.tsx:708,4211–4221` 独立只读流，重连不授写。 |
| 2 忙拒绝、下次重新查询 | 已实现 | `Hub:1571–1606`、`Bus:298–326,378–405`、`U/hooks/useZCodeAgentService.ts:109–140,165–168`；比较 state 和 ownerBusy，重新查权仍只读可清旧提示，不改变 lease。 |
| 3 detached owner 树释放 | 已实现 | `Owner:543–596,686–690` 先封树释放并排空，`Hub:1488–1515,1612–1709` 复核旧写代后签发新 lease。 |
| 4 握手中两端退出 | 已实现 | `Hub:1438–1473,1631–1656,1681–1709,1795–1816` 摘 pending 并复查原对象和写租约，迟到结果不改同号后继。 |
| 5 重挂保留 Host | 已实现 | `Hub:385–448` 检查占用和交接，仅更新窗口绑定，不复制 Runtime 或写代。 |
| 6 远端换代 | 部分 | `Registry:584–755`、`Remote:313–362,492–534,961–975` 有旧回调屏障；失败提示到渲染端不伪造停止尚未逐路证齐。 |
| 7 后台 run 保活 | 部分 | `Hub:448,1571–1578`、`Bus:208,298–326,378–405,480,539–560,610–611` 有 run 路由和原件释放；所有后台终态到最终回收链未闭合。 |
| 8 静态清理与导入导出 | 部分 | `Hub:182–239,806–883`、`Owner:543–596`、`Bus:378–405` 支持 owner/lease 分工；未完成全目标文件占位、冲突、导入和导出穷举，不以局部审阅代替全量审计。 |

## 7. 外部 API 控制面

本节省略 `X/` 前缀，含规格 184–203 行适配层合同。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 先握手、错误帧和标准输出 | 已实现 | `stdio.ts:47–69,98–196`、`http.ts:321–381`、`dispatcher.ts:98–136,189–213` 分流握手与请求；maxLineBytes 已验正安全整数。 |
| 2 loopback、Bearer、替换和过期 | 已实现 | `http.ts:40–48,248–258`、`auth.ts:24`、`connections.ts:139–176` 绑定 lifetime，删除、替换与到期撤销旧连接。 |
| 3 同 clientId 两连接 | 已实现 | `connections.ts:47–96`、`Source:80–115,128–174` 使用独立连接 signal，不按声明 clientId 分享写权。 |
| 4 HTTP、stdio、可信 relay | 部分 | `dispatcher.ts:189–266`、`handlers.ts:427–484` 统一调用 Agent；未独立证实所有可信 relay 都注入同一物理 Agent。 |
| 5 queue/input/approval/session | 已实现 | `handlers.ts:468–484,522–555,686,736–778,860` → `Source:272–292` → `Inbox:281–367`，未另设 accepted 表。 |
| 6 复投和未知查询 | 已实现 | `handlers.ts:379–404,700–709`、`Inbox:439–452,622–667`、`T/client.ts:383–411,441–467` 只按原键查询一次，业务 failed 不作未知。 |
| 7 abort 与迟到 ACK | 已实现 | `connections.ts:139–176`、`Source:82–103,159–197,272–292` 区分 active 和 committed，只清本代，已进入操作按原结果收尾。 |
| 8 目标原值和授权 | 已实现 | `dispatcher.ts:161–181,251–266` 先验原值后解析；`handlers.ts:134–164,607–612`、`connections.ts:8–17,78–96` 复核 cwd、identity、端点、会话和 existing-only。 |
| 9 连续事件 | 已实现 | `subscriptions.ts:105–144,240–255,352–355` 基于 readSessionEvents，错 session、seq 或 epoch 拒绝，不合成补帧。 |
| 10 订阅背压 | 已实现 | `subscriptions.ts:474–515,568–625,655–668`、`http.ts:391–443` 按连接串行 poll，等待 sink，再推进游标并按上限或关闭收尾。 |
| 11 能力交集 | 已实现 | `dispatcher.ts:48,98–136,213–286`、`handlers.ts:434–450` 握手冻结与逐请求 handler/能力复查并存。 |
| 12 ACK 与派生绑定 | 部分 | `handlers.ts:339–379,468–484`、`Admission:109–123`、`Agent:1697–1755` 有目标、命令和 child 校验；所有 interaction/child 与 clientId 错配组合未逐项证实。 |

## 8. 会话执行恢复

以下文件在 `K/runtime/methods/`：`R` = `resume-recovery.ts`，`C` = `resume-recovery-checkpoint.ts`，`H` = `recovery/resume.ts`。恢复是水化与对账，`executionResumed: false` 不是执行成功凭据。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 只读工具候选 | 已实现 | `R:104–123,381–393`、`C:184–198`、`H:250–289` 校验只读、原输入与已验证边界，只输出候选，不调用模型或工具。 |
| 2 重复调用号、输入及声明位置 | 部分 | `R:70–83,104–123` 遇到工具、位置、输入冲突才将声明记空；同号且字段完全相同仍进入 selectToolPartsForHistory，不能由此证明所有重复号一律进入 unknown。 |
| 3 provider-native 同号 | 已实现 | `R:67–69,83–87,110–119` 分离本地与 provider 回执。 |
| 4 usage 完成缺唯一回执 | 已实现 | `C:118–128,167–175` 仅唯一完成或错误结果可对账，缺证据保留未知。 |
| 5 用户输入缺 promotion | 已实现 | `R:423–457,473–514` 按原行和序号 CAS，未知保留并再次读取，不重发。 |
| 6 后台缺回执 | 已实现 | `R:458–464,495–505` 仅旧后台通知 discarded/session_resumed，非 admitted 不重复结算。 |
| 7 遗留审批 | 已实现 | `R:216–219`、`C:88–94,178–185` 只投影待确认，不恢复旧 waiter。 |
| 8 todo/target 不可读 | 已实现 | `H:233–243`、`recovery/context.ts:6–52` 两者独立默认 unavailable，读取异常不阻断历史。 |
| 9 checkpoint 无效、过期或缺失 | 已实现 | `C:68–81,122–128,185–193` 区分 notRead、missing、invalid、stale 和 verified，仅有真实证据才生成候选。 |
| 10 恢复事件发布失败 | 已实现 | `H:267–294` 先发布再 finishRecovery；`R:157` 的清理不提前发生。 |
| 11 warm/history-only | 已实现 | `H:50–81,143–151,211–214,277–278`、`R:50` 仅冷恢复 owner 取得 opening，缺 opening 时不分类中断。 |
| 12 unknown 全局阻断 | 已实现 | `C:174–193` 未知使 requiresConfirmation 为真，并截断候选生成。 |
| 13 historyFirst 失败与 READY | 已实现 | `Gateway:794–818,846–869` 失败不重启，捕获原 opening/ready，guard 拒绝新写；`Inbox:381–393,439–452` 另行回放原键。 |

## 9. 上下文经济性

本节省略 `K/`；`Usage` = `runtime/methods/turn-model-step-usage.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 缺 cache 字段 | 已实现 | `Usage:52–103` 区分未报告与实际 fingerprint，缺报不复用旧命中。 |
| 2 仅 cache 子集不算总量 | 部分 | `Usage:119,207–245`、`runtime/helpers/tool-result.ts:43–55`、`runtime/methods/compact.ts:297–338` 有分层，未穷尽各 provider 缺报进入 boundary 的转换。 |
| 3 损坏或未闭合工具对 | 已实现 | `runtime/helpers/compact-selection.ts:18–77,127–178,322–337`、`runtime/methods/compact.ts:200,445` 原始历史先扫描再投影。 |
| 4 持久化及替换失败 | 部分 | `runtime/methods/compact-active.ts:800`、`Usage:52` 定位 reset；所有部分写入及 replacement 异常均跳过该点未逐分支证实。 |
| 5 token/byte 双预算与预览 | 已实现 | `tool/result-persistence-format.ts:26–42,111–122`、`tool/executor/result-serialization.ts:84–119,144–187,246–290`、`runtime/helpers/tool-result.ts:103–109,148–151` 区分非法值、显式零和 artifact 预览。 |
| 6 前缀与最终 provider 投影 | 部分 | `context/builder.ts:285–294,429–459,504–505`、`runtime/methods/turn/model-step.ts:181`、`Usage:68–103` 有稳定段和最终归因入口；冷恢复、切模型、流式/非流式及压缩后快照未逐组合证齐。 |
| 7 Context Service 边界 | 已实现 | `Context:318–378,439–487,761–790,907–938` 管 watcher、索引授权和释放；prompt 指纹、观测与 reset 在上述 CLI 链，不把索引代作为第二份经济性状态。 |

## 10. Agent Team Runtime

`Tasks` = `K/runtime-task/registry.ts`，`Team` = `K/subagent/runtime-task-registry.ts`（更正前轮不存在的 runtime-agent-team.ts 路径），`Runner` = `K/subagent/runner-implementation.ts`。

| 组号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| AT01–06 父子登记、错父、冷恢复、seed、移除 | 部分 | `Tasks:674–706,826–855`、`Team:177–191,336–456,584–591`、`Runner:369–402` 登记与历史分离；V4 seed 和关闭移除全链未闭合。 |
| AT07–12 版本、冲突与恢复中替换 | 已实现 | `Tasks:344–389,522–576,674–688`、`Team:177–191,336–456,631` 检查原登记、作用域、版本与 member/child collision。 |
| AT13–18 waiter、park、回滚、stale patch | 部分 | `Tasks:706–768,808–855`、`Runner:928,2476–2482` 按登记等待和回滚；非法时间、park/unpark 与同名换代的组合未证齐。 |
| AT19–20 owner close、硬退出 | 部分 | `Team:456,584–591` 将遗留运行事实投影为 lost；owner close 抛错后只清原代的异常收尾未完全核对。 |
| AT21–22 同步重入、迟到终态和 Windows 冷恢复 | 部分 | `Tasks:768–826,855–889`、`Runner:1033–1088`、`Team:336–456` 有发布与原件复核；Windows 冷恢复和同步重入交错未完全串证。 |
| AT23–24 声明版本、冲突、依赖与回滚 | 已实现 | `Team:95–107,204–241`、`Tasks:365–421`、`Runner:2476–2482` 按执行代和版本更新文件/依赖，Windows 折叠大小写，准备失败回滚原件。 |

补充边界：`Tasks:855–889` 与 `Runner:928` 是等待入口；`K/runtime/file-touch/index.ts:81–95,260`、`K/runtime/file-touch/exchange.ts:60–94,164` 是实际触碰与跨进程交换，不把 WorkClaim 当第二份实际冲突索引。通知格式不是终态提交的独立证明。

## 11. 共享线协议校验

`Wire` = `P/zcode-protocol/external-api.ts`，`Legacy` = `P/zcode-protocol/index.ts`。shared 只验证单条消息，不裁决跨请求写权。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 内部恢复事件（第 7 行） | 已实现 | `apps/zcode-cli/packages/contracts/src/events/session.events.ts:211–249`、`H:3,267–289`、`C:68–81,174–178` 使用类型投影，缺锚不补造；`B/zcode-protocol/session-mapper.ts:401–443`、`Legacy:1487–1500` 白名单映射，兼容无 recovery 旧事件。 |
| 1 v1/v2 与能力 | 已实现 | `Wire:8–38,111–136,201–262,284` 只列六组，v1 排除 sessions.write、v2 取交集并支持扩展；`X/dispatcher.ts:98–136`、`T/client.ts:208–231` 校验握手。 |
| 2 原值 ID、stop、创建与订阅上下限 | 已实现 | `P/zcode-protocol-v4/core.ts:11–18`、`Wire:78–83,272–304,319–381,398–426,517–559,594–628` 区分 ID 和正文，保留 stop 执行号、创建成功会话号及订阅生效边界。 |
| 3 派生绑定 | 已实现 | `P/zcode-protocol-v4/command.ts:411–477,482–500` 校验父、命令种类、对象自有 replacementKind 与 CAS，未借 schema 授权。 |
| 4 只读 lease 与私有路由 | 已实现 | `P/session-resident/index.ts:29–47,168–211,232–258,286–341,361–373,484–519,535–557` 共用严格解码，区分初订阅和 resync，复核只读方法、目标及 candidate 帧。 |
| 5 run lease 与远端 Hook | 已实现 | `P/task-realtime-core.ts:124–132,221,307–311,373`、`Bus:298–326,374–405,480,539–560` 检查 workspace key、run/trace、Hook 身份与原 Host 对象。 |
| 6 Source 描述符与端口 | 部分 | `P/validation.ts:813–852,883–886`、`P/source-server/contracts.ts:347–357`、`Remote:313–362,492–534` 校验新句柄、代以及实际 attachment；首连可省 workspace 与绑定后强制要求的全部消息形状未核完。 |
| 7 导出与扩展兼容 | 已实现 | `Legacy:143–145,227–251`、`P/zcode-protocol-v4/core.ts:8`、`P/zcode-protocol-v4/toolDisplay.ts:10,144` 同源版本和 display schema，Map 隔离原型名；`X/types.ts:47–62,86–92` 仍使用 shape、extend、omit 和 safeExtend。 |

## 跨范围与保留结论

- **自动更新不属这 11 个专题。** `docs/specs/cross-platform-packaging.md:133–145,242` 仅约定本地更新元数据；`docs/desktop/post-update-release-notes.md:3,19` 已注明旧 updater 和验证入口退役。`packages/desktop/src/main/pluginSandbox/session.ts:18` 注释仍提 auto-updater，不能当作当前存在更新客户端的证据。旧说明与现行实现之间的冲突单列，不恢复旧模块，不计作专题缺失。
- 保留旧路线图 `docs/specs/desktop-agent-evolution.md:76–148` 的边界：窗口、Web、终端等是入口，不是第二份执行权威；Hub/Source 负责归属与代，CLI Inbox 负责 accepted。**并行模型永久失败后逐 ask 取消、单次 node-settled 到 run-settled 的完整时序仍未证实**，不将 Team 的任务登记或通知格式当作该链的完成证据。
- `workspaceIdentity?.trim() || workspacePath` 是身份键，不能代替真实 cwd；remoteSessionId、物理连接、Source 身份和写权不可互换。前轮把 C8 删除、C9 多端、C10 静态审计均列为缺失；本轮按实际 owner 分别改为已实现、部分、部分。仍需优先跟进 C1 启退交错、C5 封写与旧 RPC、C9 多端恢复、Team 关闭和恢复重复号语义。
- 本次仅改 Markdown，不引入代码导入、类型、运行依赖或临时工程文件；未做全树冲突与占位穷举、编译或动态验收，不据此宣称工作树或工程验证通过。
