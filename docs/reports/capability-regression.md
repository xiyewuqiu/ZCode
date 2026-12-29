# 能力回归评估报告（Wave 5 v2，基线 `wave5/wave4-baseline` / `a3b97873`）

**基线：`wave5/wave4-baseline` / `a3b97873`（2026-12-29）。** 本报告基于当前检出的 `docs/specs/`、源码与测试源码，按能力面汇总实现入口、回归断言位置、Wave 5 v2 行为等价整理的覆盖面、未验证的运行时场景与主要风险。本轮只创建本报告文件；未修改源码、规格、其他报告或 `HANDOFF.md`，未做 Git 写入。

## 判定口径

- **静态已实现**：当前 HEAD 的源码存在对应入口、所有者与边界检查，规格与测试源码可追溯；**不代表该能力或验收场景已在当前基线运行通过**。
- **回归断言位置**：只证明测试源码存在相应断言；本轮未执行任何测试、构建、类型检查、lint、knip、freshness 或全量 `Verify`。
- **Wave 5 v2 范围**：`6f23d1fa..a3b97873` 的 L01–L28 单域提交。L01–L24 为代码/脚本/文档/插件整理，L25–L28 为文档与报告；行为等价结论只来自静态阅读 diff 与当前源码，不等价风险按能力面单列。
- **行号**：从 1 起，路径相对仓库根目录。

## 能力面总览

| 能力面 | 规格验收 | 静态状态 | Wave 5 v2 覆盖 | 未验证与主要风险 |
| --- | --- | --- | --- | --- |
| 本地中央执行服务 | `docs/specs/local-central-service.md:74-81` | 入口齐 | L08/L09/L10 共享桥、契约与注释；L18 服务代理 | Electron 真实 fork/exit/两窗交错未运行；组合根与 Hub 状态多 |
| 多 surface attach | `docs/specs/multi-surface-attach.md:33-37,58-62` | 入口齐 | L06 文案；L14 旧连接判定；L15 Android 文案 | 浏览器手势零写、Android 真机、终端真实链路未运行；Web 缺少直接测试源码 |
| 命令准入 | `docs/specs/command-admission.md:185-206` | 入口齐 | L04 准入键/队列项；L11 任务投影；L01 共享帧校验 | 并发竞争、丢 ACK、stale-run、旧 RPC 排空未复跑 |
| 索引增强 v3 | `docs/specs/indexing-enhancer-v3.md:46-53` | 入口齐 | L19 context-engine 拆分去重；L25 code-index 文档 | 真实索引进度/删除排空/模型多跳未运行；大批量搬移需 CI 补证 |
| Source authority 重连 | `docs/specs/source-authority-reconnect.md:84-96` | 入口齐 | L07 文案；L08 registry 清理；L13 POSIX 转义；L18 代理 | 真实 SSH/WSL/Docker 断线、上传断点、provision 交错未运行 |
| 跨窗口接管 | `docs/specs/cross-window-takeover.md:163-173` | 入口齐 | L07 提示；L08 回包摘除；L16 注释；L17 接管判定与 UI | Electron 关窗/子进程清理/忙接管 E2E 未运行 |
| 外部 API 控制面 | `docs/specs/external-api-control-plane.md:171-182` | 入口齐 | L12 HTTP 413 错误复用；L01 共享帧辅助 | SSE/stdio 真背压、连接替换与能力撤下矩阵未运行 |
| 会话执行恢复 | `docs/specs/session-execution-recovery.md:152-164` | 入口齐 | L04 准入辅助；L19 session-control 回执校验提取 | 崩溃/发布失败/historyFirst 真实重启未注入运行 |
| 上下文经济 | `docs/specs/context-economics.md:175-185` | 入口齐 | L02 缓存累计 helper；L19 context/stream 提取；L16 store 注释 | provider 实抓、冷恢复/切模/流式×非流式/compact 组合未运行 |
| Agent Team | `docs/specs/agent-team-runtime.md:168-179` | 入口齐 | L03 lifecycle/settlement/registry 去重；L22 workflow 注释 | Windows 冷恢复、并发 ask、硬退出重试交错未运行 |
| 共享 wire 校验 | `docs/specs/shared-wire-validation.md:7,26-32` | 入口齐 | L01 topic issue helper；L08/L13/L14/L17 边界谓词 | 污染 ID 矩阵、大帧分片、导出快照未运行 |
| 桌面/CLI/插件/远程 | `docs/specs/cross-platform-packaging.md:246-252` 等 | 入口齐 | L05/L06/L15/L18/L20–L24 多域整理 | 真实打包、TUI 交互、插件 CDN/SEA、真机远控未运行 |

## 1. 本地中央执行服务

- **当前实现入口：** `packages/services/src/localRuntimeComposition.ts:77-163` 以 `adopt`、单飞 `startFlight` 与关闭回收固定唯一集合；`packages/services/src/localRuntimeComposition/centralService.ts:73-163` 的 `prepareLocalCentralService`、`runLocalCentralOperation`、`assertLocalWorkerSpawn` 复核发布实例、项目/索引操作与 Worker 角色；`packages/services/src/localRuntimeComposition/windowSurface.ts:5-44` 只暴露管理面并复用只读 `getStorageStartupState`；`packages/services/src/node.ts:642-681` 接入 Desktop 组合，`:2717-2790` 执行关闭屏障；`packages/desktop/src/main/localExecutionProcess.ts:19-100` 负责根发现、登记、`InitLocal` 与配对端口；`packages/desktop/src/main/sessionResidentHub-implementation.ts:46-66,188-221,247-307` 持唯一根并处理退场与重挂。
- **回归断言位置：** `packages/desktop/test/localExecutionColdAttach.test.ts:120-189` 覆盖 C1-1 冷开空库、C1-2 管理面、C1-3 读库关闭；`packages/desktop/test/sessionResidentAttach.test.ts:232-329,411-460,650-720,1244-1290,1556-1603` 覆盖加入/关闭、首读断开、保活、只读拒绝与重挂。均只确认断言存在，本轮未执行。
- **Wave 5 v2 覆盖：** L09 `449cff85` 对齐 `packages/desktop/src/local-execution/CONTRACT.md:1-17` 的公共入口与就绪说明；L10 `b78132e3` 更新 `packages/services/src/node.ts:1331-1335` 工厂归属注释；L08 `abdd2b3c` 的 `packages/desktop/src/host/session-resident/bridge.ts:49-54,149-250` 将五类 `pending` 回包改为先摘除再结算，保留原顺序；L18 `ee60b103` 的 `packages/client/src/remoteServiceAccess.ts:427-439,514-522` 统一频道代理构造，保持原 `getChannel` 调用顺序与 `=== true` 判定。静态未发现分支或协议字段变化。
- **未验证运行时场景：** Electron 真实 `utilityProcess.fork`、延迟真实 exit、A/B 两窗同步交错、`InitLocal` 投递失败与端口关闭；无窗执行根与窗口 Host 的真实进程生命周期。
- **主要风险：** 中央组合、Hub 注册表与关闭屏障共享多段时序，静态断言无法替代 Electron 进程实测；`packages/services/src/localRuntimeComposition.ts` 与 `packages/desktop/src/main/sessionResidentHub*.ts` 均未在本轮复跑。

## 2. 多 surface attach

- **当前实现入口：** Web URL 语法与入口分流见 `packages/web/src/session-attach/index.ts:14-54` 与 `packages/web/src/main.tsx:90-110,188-206,325-435`；目标核验、定向读取与绑定见 `packages/web/src/platform/webAttachment.ts:44-136,441-469`；只读服务收窄见 `packages/web/src/platform/webAttachmentSession.ts:43-142`；控制器代际检查见 `packages/web/src/session-attach/controller.ts:121-260` 与 `packages/client/src/session-attach/controller.ts:57-143`。终端客户端与控制器见 `apps/zcode-cli/packages/cli/src/terminal-attachment/client.ts:146-165,208-231,392-503`、`.../terminal-attachment/controller.ts:58-112,398-452`。Android 原生白名单与恢复见 `packages/android/app/src/main/java/com/example/zcode_mobile/remote/RemoteControlUrlPolicy.kt:23-61`、`packages/android/app/src/main/java/com/example/zcode_mobile/MainActivity.kt:61-84,160-184`、`packages/android/app/src/main/java/com/example/zcode_mobile/ui/RemoteControlApp.kt:810-870`、`packages/android/app/src/main/java/com/example/zcode_mobile/remote/RemoteControlKeepAliveService.kt:20-30`。
- **回归断言位置：** 终端断言 `apps/zcode-cli/packages/cli/tests/argument-parsing/terminal-attachment.cases.ts:58-121`；Android instrumentation 断言 `packages/android/app/src/androidTest/java/com/example/zcode_mobile/ExampleInstrumentedTest.kt:58-163,248-415`；跨窗状态 E2E 候选 `packages/desktop/test/e2e/conversation-session/runtime/manual-review/pending/conversation-session-cross-window-status.test.ts:35-83`。Web 定向 URL/控制器在本次静态检索中未找到直接测试源码，只能看到上述 E2E 候选与 `apps/dev-docs/test/featureBoundaryGraph.test.ts:225` 的静态引用检查，属于断言缺口。
- **Wave 5 v2 覆盖：** L14 `c1c0336b` 在 `packages/web/src/main.tsx:334-433` 提取 `isStaleAttempt` 并保留各异步边界的原时序判断；L15 `5739f444` 更新 Android 保活通知说明（`values/strings.xml:34`、`values-zh-rCN/strings.xml:35`）与 `RemoteControlKeepAliveService.kt:20-30` 注释，未改页面协议；L06 `4442133f` 对齐 CLI/UI 中文术语（`apps/zcode-cli/packages/i18n/src/locales/zh-CN.ts:252-260,319-322`、`packages/ui/src/i18n/locales/zh-CN.ts:4301-4305`）。
- **未验证运行时场景：** 浏览器/E2E 的完整交互手势“业务写 RPC 为零”、BFCache 与前后台交错、Android 真机旋转/通知唤醒/旧远控拒绝、终端对真实回环 External API 的附加与 `/reconnect`。
- **主要风险：** Web 侧缺少可复用的直接测试源码，主要依赖待运行 E2E；L18 的 `RemoteServiceAccess` 代理重构属跨 surface 公共装配，改动面大但本报告只抽核关键 diff。

## 3. 命令准入

- **当前实现入口：** Source 写权与封写见 `packages/services/src/zcode-agent/sourceSessionWrites.ts:75-125,128-311`；会话写准入、一次性创建与 child 绑定见 `packages/services/src/zcode-agent/sessionWriteAdmission.ts:22-29,80-163`、`sessionCreationAdmission.ts:24-87`、`sessionChildBinding.ts:32-142`；Agent 路由/交互复核见 `packages/services/src/zcode-agent/zcodeAgentService-implementation.ts:237-289`、`zcodeAgentServiceConversation.ts:257-277,380-459`、`zcodeAgentServiceRoutes.ts:194-300`、`zcodeAgentServiceInteraction.ts:448-465`。CLI 唯一准入见 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/inbox.ts:35-49,243-245,279-367,442-487,623-660,704-745`、`executor.ts:107-116`、`input-admission.ts:140-168`、`v4-gateway.ts:2811-2940,3094-3102`；旧 RPC 屏障见 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts:262-335,700-840`。共享命令 schema 见 `packages/shared/src/zcode-protocol-v4/command.ts:447-505,595-628`。
- **回归断言位置：** `apps/zcode-cli/packages/bootstrap/tests/command-inbox.test.ts:37-793,1432-1545`、`session-release-under-directory.test.ts:48-784`、`v4-native-selection-side-chat.test.ts:73-247`；桌面侧只读入口断言见 `packages/desktop/test/sessionResidentAttach.test.ts:1244-1290` 与 `packages/desktop/test/sessionResidentTakeover.test.ts:388-433`。本轮未执行。
- **Wave 5 v2 覆盖：** L04 `ed5780cc` 在 `inbox.ts:35-38,464-465` 复用 `foregroundGateKey`，在 `inbox.ts:243-245` 固化 `queueItemIdForCommand` 并在 `executor.ts:112-113` 复用；`input-admission.ts:155-167` 将两种模型选择来源改为同一稀疏复制逻辑，保留原 `!fallback` 拒绝分支。L11 `6f457601` 删除 `zcodeTaskIndexSyncer.ts:1908` 与 `zcodeTaskServiceAdapter.ts:1216` 的恒等 `fromZCodeMode` 转换。L01 `66353643` 在 `packages/shared/src/zcode-protocol-v4/transport.ts:214-215` 抽出 topic issue 构造，仅供 conversation/sessions-index/workspace-config 帧校验。静态阅读未发现拒绝分支、键格式或 ACK 语义变化。
- **未验证运行时场景：** 同 owner 竞争、同键改意图冲突、丢 ACK 原键查证、child 反向绑定、blocked edit、stale-run 三路复现、旧 RPC close/resume 排空交错。
- **主要风险：** 准入链路横跨 services、bootstrap、CLI 与桌面；`command-inbox.test.ts`、`session-release-under-directory.test.ts` 等关键回归本轮未跑，且 `inbox.ts` 同时承载 V4 与 legacy 两类请求。

## 4. 索引增强 v3

- **当前实现入口：** Host 增强器状态与授权代见 `packages/services/src/prompt-enhancer/promptEnhancerService.ts:120-183,328-362`，有界切片读取见 `:186-256`；生成前/终稿守卫与工具分类见 `packages/context-engine/src/promptEnhancerRun.ts:64-118,288-398`、`promptEnhancerTools.ts:39-104`、`promptEnhancerEvidence.ts:117-187,278-386`；索引授权与删除排空见 `packages/context-engine/src/indexRegistry.ts:209-290`、`packages/services/src/context/contextService-implementation.ts:189-219,316-349`、`contextServiceEngines.ts:190-219,304-330,395-417`；CLI 直读 facade 见 `apps/zcode-cli/packages/cli/src/prompt-enhancer-service.ts:41-55,91-169`。
- **回归断言位置：** `apps/zcode-cli/packages/core/tests/context-index-registry.test.ts:104-159,322-407,554-646` 覆盖删除代际、只读工具准入与撤权；`apps/zcode-cli/packages/cli/tests/prompt-enhancer-v2.test.ts:976-1055,1719-1848,2043-2170` 覆盖取消/同号重开、授权失效、句柄截断与降级状态。本轮未执行。
- **Wave 5 v2 覆盖：** L19 `336277d0` 是 v2 中最大规模的核心整理：`packages/context-engine/src/hybridQuery.ts:58,436` 将候选/融合/overlay 辅助迁到 `hybridQuerySupport.ts:31-134,279-426` 并仅保留 `normalizeOverlayKey` 再导出；`sqliteQueries.ts:4-11` 复用新 `sqliteQueryRows.ts:6-79` 的行类型、映射与 `parseImports`；`moduleResolution.ts:1-22` 统一扩展名与 TS/JS 重写表，供 `imports.ts:11,141-144` 与 `workspaceConfigResolver.ts:32-38,151-170` 共用；同时删除内部接口 `WorkspaceConfigResolver.resolveSpecifier` 从未使用的第四参（`workspaceConfigResolver.ts:33-38`，该接口未从 `packages/context-engine/src/index.ts:1-47` 公开导出）。L25 `5192d679` 只对齐 `docs/specs/code-index-v3.md` 文本。静态阅读未见查询权重、状态码或授权代判断被改写。
- **未验证运行时场景：** 真实索引构建期间重开、删除排空时新代启用、SQLite 召回/FTS/trigram 结果回归、模型多跳与末帧取消的真实流式跑法。
- **主要风险：** L19 在 context-engine 中搬移约 600 行并重构导入解析与 SQLite 行辅助，静态架构/导出检查通过不等于查询行为不变；`context-index-registry.test.ts` 与 `prompt-enhancer-v2.test.ts` 未执行，需由 CI 或定向回归补强。

## 5. Source authority 重连

- **当前实现入口：** `packages/server/src/source-server/transportAdapter.ts:267-324,343-374,718-864` 持 target lease、校验 Source identity 与 ingress 归属；`packages/server/src/source-server/sourceServerTransportRuntime.ts:14-16,68-120,144-186` 绑定命令生命周期、双路 EOF/子进程 exit 与取消；`packages/desktop/src/host/sourceServerConnectionManager.ts:458-543,1287-1746` 管理连接、握手 `server-info.serverId` 与上线发布；`packages/desktop/src/main/providerProvisioningEnvironmentCoordinator.ts:70-151,183-243` 管理单 lane 替换；`packages/desktop/src/main/desktopMainIpcRemote.ts:151-154,377-399`、`packages/desktop/src/main/desktopRemoteSessions.ts:548-593,654-756,806-944`、`packages/desktop/src/host/windowRemoteConnectionRegistry.ts:311-345,498-566,940-1125,1436-1495,1710-1728` 管理逻辑代、ACK 与同路径隔离。
- **回归断言位置：** `packages/server/test/sourceServerTransportRuntime.test.ts:29-101`；`packages/desktop/test/providerProvisioningEnvironmentCoordinator.test.ts:12-187`；`packages/desktop/test/windowRemoteConnectionRegistry.test.ts:71-136`；`packages/desktop/test/desktopMainIpcRemoteReady.test.ts:10-82`；E2E 候选 `packages/desktop/test/e2e/conversation-session/remote/connection/conversation-session-r3-stale-generation.test.ts:121-325`。本轮未执行。
- **Wave 5 v2 覆盖：** L07 `981d1363` 让 `desktopRemoteSessions.ts:754` 复用 `:863` 的 `reconnectFailure` 常量，值与原字面量一致；L08 `abdd2b3c` 在 `windowRemoteConnectionRegistry.ts:316` 去掉恒等三元、`:359-364,825,872` 统一摘除 close/reconnect 订阅、`:1221-1223` 复用 `EntryRequest` 参数形状，并更新 `:1-9` 所有权注释；L13 `d94ffd64` 让 `docker-backend.ts:26`、`wsl-backend.ts:23` 与 `sourceServerTransportRuntime.ts:5,14-15` 共用 `posixShell.ts:1` 的转义；L18 `ee60b103` 在 `client/src/remoteServiceAccess.ts:427-439` 统一远端频道代理。静态阅读未发现错误码、重试或代际字段变化。
- **未验证运行时场景：** SSH/WSL/Docker 物理断线、首块上传中断、仅取消单次调用、`server-info.serverId` 变更、真实 Electron 换代与 provision 重入交错、手机 replayable 补帧。
- **主要风险：** Adapter/Manager/Registry 三层各持一部分连接事实，回归以合成替身为主；E2E 候选尚未运行；L18 的客户端代理与 provider 批量整理未逐文件穷举。

## 6. 跨窗口接管

- **当前实现入口：** `packages/desktop/src/main/sessionResidentHubSubscriptions.ts:30-220,223-552` 分离首写 owner 与只读 lease 并维护 pending 握手；`sessionResidentHubRouting.ts:347-680` 处理 owner 不可用、释放、忙拒绝与接管结算；`sessionResidentHub-implementation.ts:247-371` 重挂只更新窗口 generation/lease 元数据；`packages/desktop/src/host/session-resident/owner-bridge.ts:543-720` 叶优先封树、释放 runtime、排空订阅后提交接管，`:722-734` 统一 dispose；`packages/desktop/src/main/taskRealtimeBus/bus.ts:308-340,378-414,523-563,603-621` 维护 run lease 与 owner 路由。UI 侧写权与提示见 `packages/ui/src/session-resident/contract.ts:126-133`、`SessionResidentAccessNotice.tsx:44-79`、`packages/ui/src/hooks/useZCodeAgentService.ts:103-170`、`packages/ui/src/v4/SessionPane.tsx:708-711,4210-4236,4883-4940`。
- **回归断言位置：** `packages/desktop/test/sessionResidentTakeover.test.ts:338-368,388-433,571-735,837-965,1055-1250`；`packages/desktop/test/sessionResidentAttach.test.ts:1090-1160,1244-1290,1556-1603,1781-1810,1945-1983`；E2E 候选 `packages/desktop/test/e2e/conversation-session/runtime/manual-review/pending/conversation-session-c10-retained-host.test.ts:191-306`、`packages/desktop/test/e2e/conversation-session/runtime/manual-review/pending/conversation-session-close-confirmation.test.ts:916-1371`。本轮未执行。
- **Wave 5 v2 覆盖：** L08 `abdd2b3c` 在 `bridge.ts:49-54,149-250` 抽 `takePending` 并保持“先删原请求再结算”顺序，在 `windowRemoteConnectionRegistry.ts:316` 去掉恒等条件；L17 `6f38939c` 在 `SessionResidentAccessNotice.tsx:54-76` 提取 `isTakeoverState`，在 `contract.ts:132-133` 复用 `remote-connection-flow/contract.ts:15-24` 的远端判定（旧逻辑为该谓词的逐项否定，等价）；L07 `981d1363` 复用重连提示常量；L16 `7196b529` 只改 `packages/ui/src/store/zcodeSessionStoreTypes.ts:154-163` 的过期分桶注释。
- **未验证运行时场景：** Electron 真实关窗、child tree 释放、重挂失败回滚、忙接管 UI、后台 Bash/定时任务终态与跨窗状态提示的真实 E2E。
- **主要风险：** 写权由 Hub、Host bridge、TaskRealtimeBus 与 UI 共同裁决，E2E 用例仍位于 `manual-review/pending`；L17 的谓词复用以静态对照确认字段一致，未运行 UI 回归。

## 7. 外部 API 控制面

- **当前实现入口：** 握手/能力/原始目标预检见 `packages/server/src/external-api/dispatcher.ts:97-150,161-290`；HTTP loopback、认证、连接 TTL/替换、413 与 SSE 见 `packages/server/src/external-api/http.ts:86-169,218-506`；stdio 首帧/行上限/单写队列见 `stdio.ts:42-196`；连接 scope 与生命周期见 `connections.ts:47-190`；写命令统一构造 V4 envelope 与 ACK 校验见 `handlers.ts:186-242,320-367,386-425,594-664`；事件连续读取与订阅背压见 `subscriptions.ts:120-178,276-390,485-660`；能力表与 v1/v2 协商见 `packages/shared/src/zcode-protocol/external-api.ts:8-48,111-136,197-264`。
- **回归断言位置：** `packages/server/test/externalApi.test.ts:207-297,297-801,917-1503,1907-2262,2507-3374` 覆盖协商、dispatcher、写权、订阅、HTTP、stdio 与 SSE。本轮未执行。
- **Wave 5 v2 覆盖：** L12 `bc1ae291` 在 `packages/server/src/external-api/http.ts:132-138` 抽出 `requestBodyTooLarge`，将声明的 `Content-Length` 超限与流式计数超限都交给统一 413 映射（`responseStatusForError` 在 `:86-109` 将 `payloadTooLarge` 映射为 413）；L01 的共享 topic issue helper 不改变 External API 信封 schema。静态未发现状态码、错误码或能力交集变化。
- **未验证运行时场景：** 真实 SSE/stdio 背压与断连、连接替换/TTL 竞态、能力在会话中途撤下、大帧/流式事件连续性与多客户端竞争。
- **主要风险：** `handlers.ts` 与 `subscriptions.ts` 是多方法共用适配层，固定端口与长稳行为依赖未执行的 `externalApi.test.ts`；L12 只改 HTTP 请求体错误路径，仍需真实 HTTP 集成确认 413 JSON 响应一致。

## 8. 会话执行恢复

- **当前实现入口：** 中断分类、只读工具候选与已受理输入对账见 `apps/zcode-cli/packages/core/src/runtime/methods/resume-recovery.ts:39-143,156-159,424-515`；checkpoint 校验、终态判定与投影见 `resume-recovery-checkpoint.ts:45-143,145-211`；恢复水化、todo/target 降级与 `session_resumed` 发布见 `recovery/resume.ts:195-295` 与 `recovery/context.ts:6-58`；网关 READY/opening 守卫见 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts:846-860,1737-1762,3517-3548,3665-3696` 与 `commands/inbox.ts:314-323,390-399,623-660`。
- **回归断言位置：** `apps/zcode-cli/packages/core/tests/runtime-cold-recovery-checkpoint.test.ts:83-249`；`runtime-cold-recovery.test.ts:179-784`；`apps/zcode-cli/packages/bootstrap/tests/v4-cold-resume.test.ts:556-600,670-782,1482-1575`；`v4-history-first.test.ts:164-398`。本轮未执行。
- **Wave 5 v2 覆盖：** 恢复核心文件未被 L01–L24 直接修改；间接覆盖为 L04 `ed5780cc` 的准入键/队列项 helper（`commands/inbox.ts:35-38,243-245`，`executor.ts:112-113`，`input-admission.ts:155-167`）和 L19 `336277d0` 在 `packages/session-control/src/application/common/boundary.ts:64-101` 提取 CLI/App 共用的创建/分叉/发送/读视图回执校验，以及在 `application/app/index.ts:71-134`、`application/cli/index.ts:91-141` 复用。静态判断为等价抽取。
- **未验证运行时场景：** 真实崩溃/退出后的 checkpoint 生成与恢复、`session_resumed` 发布失败、historyFirst 失败后新 rename/delete、未知副作用确认阻断、warm/history-only 分支。
- **主要风险：** 恢复语义与 journal、checkpoint、队列和旧 RPC 强耦合，本轮没有任何恢复测试执行；L19 的 session-control 校验提取虽限定在回执比较，仍涉及 App/CLI 两条入口。

## 9. 上下文经济

- **当前实现入口：** cache 观测与主轮累计见 `apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step-usage.ts:68-108,187-267`；上下文估算与 compact 安全见 `apps/zcode-cli/packages/core/src/compact/manual.ts:159-172`、`runtime/methods/compact-active.ts:180-260,711-798`、`runtime/helpers/compact-selection.ts:33-80,322-337`、`runtime/methods/compact-persistence.ts:390-414`；工具结果 token/byte 双预算与投影见 `tool/result-persistence-format.ts:30-90`、`tool/executor/result-serialization.ts:84-169`、`tool/executor/result-content-projection.ts:32-64`；prompt 前缀指纹见 `context/builder.ts:400-514`、`runtime/methods/turn/model-step.ts:174-200`；Context Service 边界见 `packages/services/src/context/contextService-implementation.ts:62-69,189-219,316-349` 与 `contextServiceEngines.ts:218-220,265-320,395-417`。
- **回归断言位置：** `apps/zcode-cli/packages/core/tests/runtime-compact.test.ts:547-590,3808-3934`；`tool-search-result-budget.test.ts:23-109`；`prompt-snapshot.test.ts:217-240,396-445`；`context-builder.test.ts:33-115`。本轮未执行。
- **Wave 5 v2 覆盖：** L02 `4a7334d3` 在 `turn-model-step-usage.ts:187-198` 抽出 `addCacheHitSample`，`mainTurnCacheHitAggregateFromMessages`（`:200-228`）与 `recordMainTurnCacheHitUsage`（`:230-267`）共用同一累计公式，保留 `measuredCacheSample` 缺报返回与字段计算；L19 `336277d0` 在 `packages/context-engine/src/*` 的查询辅助提取（见 §4）与 `packages/stream-animate/src/shared/types.ts:1-13` 的默认值/推理档位归一化抽取；L16 `7196b529` 只改 UI store 初始化注释。静态未发现 token 估算、cache 观测或预算阈值变化。
- **未验证运行时场景：** provider 实测 cache 缺报/子集上报、流式与非流式主请求的最终投影、冷恢复→切模→compact→下一请求四组合、真实工具结果预算与 artifact 预览。
- **主要风险：** 上下文经济跨 CLI runtime、context-engine、services 与 UI；本轮仅抽读 L02/L19 关键 diff，未执行 `runtime-compact`、`prompt-snapshot` 等大测试文件；L19 的流式/上下文辅助提取覆盖面广。

## 10. Agent Team

- **当前实现入口：** 任务注册表与唯一投影见 `apps/zcode-cli/packages/core/src/runtime-task/registry.ts:243-303,335-432,552-637,706-887`；团队协调、版本化计划、恢复与成员事实见 `subagent/runtime-task-registry.ts:112-165,167-244,280-400,429-508,540-671`；生命周期、启动登记与收尾见 `subagent/runner-lifecycle.ts:385-462,553-715`、`runner-settlement.ts:39-255,307-579`、`runner-messages.ts:30-580`；关闭/恢复挂接见 `runtime/agent-runtime.ts:490-530` 与 `runtime/methods/subagent.ts:89-165,820-843`。
- **回归断言位置：** `apps/zcode-cli/packages/core/tests/agent-team.test.ts:61-192,193-440,441-608,609-714,715-883,884-1069,1070-1285`；`apps/zcode-cli/packages/bootstrap/tests/agent-team-v4.test.ts:32-115`；`apps/zcode-cli/packages/core/tests/subagent-background.test.ts:47-2791,2792-3271`；`await-members-tool.test.ts:90-737`；`file-touch-{conflict,exchange,settlement}.test.ts`。本轮未执行。
- **Wave 5 v2 覆盖：** L03 `32ff9755` 在 `runner-lifecycle.ts:398,416,420-462` 统一新建/续接的产物路径与父子 trace 构造（新建不写 `resumed`），`runner-settlement.ts:362,378,401-419,432-451,509,559` 用状态常量与 `backgroundCompletionPayload` 合并收尾载荷，`runtime-task-registry.ts:43-44,317,331,351,389,544` 抽取两条错误消息常量；L22 `9841694c` 更新 `dynamic-workflow-runtime/src/harness.ts:20-30,122-135,385-395` 等结算注释并复用 `causality-graph-lanes.ts:160` 的 `weakest`。静态未发现终态判定、registry key 或通知顺序变化。
- **未验证运行时场景：** Windows 路径/大小写冷恢复、并发 ask 与等待通知交错、硬退出/owner close 重试、后台任务 park/unpark 与同号重登、真实文件冲突。
- **主要风险：** Agent Team 的终态收尾跨 registry、runner、settlement 与消息恢复；v2 只做 helper/常量抽取，但本轮未复跑 `agent-team.test.ts`、`subagent-background.test.ts` 等长测试，`subagent-background.test.ts` 超过 3000 行。

## 11. 共享 wire 校验

- **当前实现入口：** 外部 API 版本/能力/原值目标与订阅上限见 `packages/shared/src/zcode-protocol/external-api.ts:8-48,79-136,197-304,398-628`；v4 物理版本与 opaque ID 见 `packages/shared/src/zcode-protocol-v4/core.ts:8-14`；命令信封/派生绑定/CAS 见 `packages/shared/src/zcode-protocol-v4/command.ts:447-505,595-628`；topic 帧校验见 `packages/shared/src/zcode-protocol-v4/transport.ts:214-343`；驻留租约与私有路由见 `packages/shared/src/session-resident/index.ts:26-75,154-433`；任务实时租约/远端 Hook 见 `packages/shared/src/task-realtime-core.ts:77-102,193-248,360-390`；旧协议白名单与恢复投影见 `packages/shared/src/zcode-protocol/index.ts:1445-1500,1826`、`apps/zcode-cli/packages/contracts/src/events/session.events.ts:211-285`、`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-mapper.ts:401-443`。
- **回归断言位置：** `packages/desktop/test/sessionResidentAttach.test.ts:969-1060`（resident/命令信封 schema）、`sessionResidentTakeover.test.ts:338-368`（接管协议严格校验）、`packages/server/test/externalApi.test.ts:1458-1503`（ACK/externalBinding）与 `:1962-2010`（能力/传输）、`apps/zcode-cli/packages/bootstrap/tests/v4-native-model-config.test.ts:287-292`（命令 schema）、`packages/desktop/test/desktopMainIpcRemoteReady.test.ts:10-82`（ready/bind 原值）。本轮未执行。
- **Wave 5 v2 覆盖：** L01 `66353643` 在 `packages/shared/src/zcode-protocol-v4/transport.ts:214-215` 抽出 `addInvalidTopicIssue`，替换三组 topic 的重复 `context.addIssue`（`:245-343`），错误 message、path 与触发条件逐字保留；L08 `abdd2b3c` 的 `windowRemoteConnectionRegistry.ts:1221-1223` 类型收紧只影响内部参数声明；L14 `c1c0336b`、L17 `6f38939c` 的边界谓词复用见 §2/§6；未改 `external-api.ts`、`validation.ts`、`command.ts` 或旧协议导出。
- **未验证运行时场景：** 污染 ID 矩阵（空白/NUL/超限）、`parseCommandEnvelope` 派生绑定组合、只读租约大帧/分片解码、同名新进程 run lease 重放、Source 跨帧时序、导出兼容快照。
- **主要风险：** shared 是全部客户端与服务端的共同依赖，单帧 schema 正确不等于跨请求授权/代际已验；本轮无 shared 独立测试执行，断言分散在桌面、服务端与 CLI 测试中。

## 12. 桌面 / CLI / 插件 / 远程能力

- **桌面：** 主进程根与 Hub 入口见 `packages/desktop/src/main/localExecutionProcess.ts:19-100`、`sessionResidentHub-implementation.ts:46-66,188-221,247-371`、`packages/desktop/src/host/sourceServerConnectionManager.ts:408-543`；Windows Inno 安装器配置见 `packages/desktop/build/installer.iss:36-66`；跨平台打包规格与验收见 `docs/specs/cross-platform-packaging.md:1-60,246-252`。回归断言来源为 `packages/desktop/test/localExecutionColdAttach.test.ts:120-189`、`packages/desktop/test/sessionResidentAttach.test.ts`、`packages/desktop/test/sessionResidentTakeover.test.ts` 与 `packages/desktop/test/desktop-native-package-policy.test.ts:53-105,193-297` 等。
- **CLI：** 协议准入与网关见 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/inbox.ts:279-367,704-745`、`v4-gateway.ts:2811-2940`；恢复见 `apps/zcode-cli/packages/core/src/runtime/methods/resume-recovery.ts:39-143`；终端挂接见 `apps/zcode-cli/packages/cli/src/terminal-attachment/controller.ts:398-452`；并发/等待/工作流/工具风险/TUI 规格分别见 `docs/specs/cli-tool-concurrency.md:156-173`、`subagent-await-members.md:256-275`、`dynamic-workflow-plan.md:84-112`、`tool-risk-reflect.md:153-159`、`tui-math-resume.md:149-170`。断言见各包 `tests/`（`command-inbox.test.ts`、`agent-team*.test.ts`、`v4-cold-resume.test.ts`、CLI `tests/` 等），本轮均未执行。
- **插件：** 内置卸载/恢复与 Catalog 过滤见 `apps/zcode-cli/packages/bootstrap/src/plugins.ts:326,442-448,1036-1058`、`apps/zcode-cli/packages/adapters/src/plugins/official-marketplace.ts:7-9,88-106`、`packages/ui/src/settings/pluginStoreListing.ts:328-383`；官方 seed 完整性见 `apps/zcode-cli/packages/bootstrap/src/app/bundled-plugins.ts:127-218,352-375`；Visualize 默认关闭与迁移见 `apps/zcode-cli/packages/adapters/src/config/file-config.adapter.ts:60,99-110`、`apps/zcode-cli/packages/bootstrap/src/app/visualize-skill-gate.ts:6-12`、`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/skill-reference-catalog.ts:32`；Gen UI 固定目录/读取与远程转发见 `packages/services/src/gen-ui/adapters/files.ts:11-28`、`packages/services/src/gen-ui/adapters/service.ts:21-62`、`packages/desktop/src/host/remoteWorkspaceServiceCollection.ts:161-163`。断言见 `apps/zcode-cli/packages/bootstrap/tests/plugins.test.ts:699-736,1312-1414`、`bundled-plugins-resilience.test.ts:1839-1850`、`apps/zcode-cli/packages/bootstrap/tests/visualize-skill-gate.test.ts:60-130`、`packages/desktop/test/e2e/plugins/installation/plugin-management-builtin-inline.test.ts:29-106`。规格见 `docs/specs/builtin-plugin-catalog-runtime-separation.md:143-170`、`visualize-cli-loading.md:61-75`、`gen-ui-output-directory.md:90-103`。
- **远程：** 传输与重连入口见 `packages/server/src/source-server/transportAdapter.ts:268-324,343-441,718-864`、`sourceServerTransportRuntime.ts:68-186`、`packages/desktop/src/host/sourceServerConnectionManager.ts:1287-1746`、`packages/desktop/src/host/windowRemoteConnectionRegistry.ts:311-345,498-566,940-1125,1436-1495,1710-1728`；Android 白名单见 `RemoteControlUrlPolicy.kt:23-61`；远端后端见 `packages/server/src/remote/ssh-backend.ts:70-105`、`wsl-backend.ts:85-128`、`docker-backend.ts:39-45`；规格见 `docs/specs/remote-source-authority-reconnect.md:55-65,143-181`、`source-authority-reconnect-delivery.md:13-24`、`multi-surface-attach.md:33-37,58-62`。断言见 `packages/server/test/sourceServerTransportRuntime.test.ts:29-101`、`packages/desktop/test/windowRemoteConnectionRegistry.test.ts:71-136`、Android instrumentation `ExampleInstrumentedTest.kt:58-415`。
- **Wave 5 v2 覆盖：** L05 `ccd70f0c` 合并 CLI/TUI 建议窗口与模型可用性辅助；L06 `4442133f` 用 `apps/zcode-cli/packages/i18n/src/locale.ts:16-19` 的 `SUPPORTED_LOCALES` 派生校验并统一中文术语；L15 `5739f444` 更新 Android 通知描述；L18 `ee60b103` 在 `packages/client/src/remoteServiceAccess.ts:427-439` 统一频道代理并整理 provider/model-option-map；L20 `0ed74e9d` 合并 plugin-creator/zcode-site 脚本 helper（`apps/zcode-cli/packages/zcode-site-plugin/src/ui/model.ts:128` 抽出 `mergePage`，新增 `apps/zcode-cli/packages/zcode-site-plugin/src/ui/model.test.ts:240-255`）；L21 `5ae684c7` 合并 office 插件 viewer DOM/滚动 helper（`apps/zcode-cli/packages/office-runtime/ui/dom.ts:2-229`）；L22 `9841694c` 整理 adapters frontmatter/skills、debug、dynamic-workflow、node-repl-host 与 server-cli；L23 `ac127bb0` 清理移动/CUA 插件过期文案与无用导入；L24 `22b206d8` 共享 native-search CLI helper（`scripts/native-search-tools-cli.mjs:1-20`），并在 `scripts/run-affected-engineering-tests.mjs:66-76` 为工程测试解析增加 `@zcode/e2e-report` 源码 alias，补 `scripts/test/affected-engineering-test-cli.test.mjs:101-120`。
- **未验证运行时场景：** macOS/Linux 真实宿主机打包与签名、Windows 真实安装器、TUI 交互与公式/恢复预览、插件真实 CDN/SEA 种子与卸载恢复、Gen UI 真实 Electron/远端 RPC、SSH/WSL/Docker 真实远控与 Android 真机。
- **主要风险：** 本能力面覆盖仓库最多目录，v2 整理多为局部 helper 与文案，但 L18/L19/L22/L24 涉及跨包装配、脚本解析与工程测试选择；L24 的解析 alias 属于测试基础设施变化，不是产品行为等价项，需单独由 CI 验证其选集与执行结果。

## 静态门禁记录

以下命令直接以 `node` 运行（未使用包管理器包装），在当前 `a3b97873` 工作树上的结果：

- `node scripts/architecture/architecture-check.mjs check --changed` → `architecture: OK`，`violations: 0`，`baseline: 0`，`new: 0`。
- `node scripts/check-package-exports.mjs` → `✓ package exports 全部可解析（检查 53 个包）`。
- `node scripts/check-doc-scripts.mjs` → `✓ 已检查 1744 份文档的脚本引用，未发现阻断项。`（另有 71 处非阻断裸脚本名提示）。
- `node scripts/check-stale-doc-phrases.mjs` → `No stale doc phrases in 2390 files.`
- `git diff --check` → 无输出（当前无已跟踪工作树改动；本报告为未跟踪文件）。

本轮未执行：测试、构建、类型检查、lint、knip、freshness、全量 `Verify`、浏览器/E2E、Android instrumentation、真实 SSH/WSL/Docker 物理断线、真实 macOS/Linux 打包与签名、真实 provider 请求。

## 上报与边界

- **疑似行为变化：** 未确认。v2 中检查到的 `336277d0` 删除内部接口未使用形参、`22b206d8` 增加工程测试解析 alias 两项属于需说明的静态观察项：前者接口未从公开入口导出且调用方同步，后者影响工程测试解析而非产品运行时，均需由 CI 实测确认选集与执行结果。
- **未能静态核实：** 所有运行时场景（Electron 进程/窗口生命周期、真实网络断线、浏览器手势、Android 设备、真实 provider/索引/恢复交互、各 E2E 候选与 `manual-review/pending` 用例）；`pending` 目录用例不能当作当前自动门禁的一部分。
- **覆盖边界：** 本报告不重述 90 项规格逐项结论，也不把旧报告的历史运行数字当作当前基线结果；能力面入口与回归断言存在只证明静态可追溯，不证明当前 HEAD 已通过。
