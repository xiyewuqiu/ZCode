# 规格与实现最终复核（Wave 4.0）

**基线：`main` / `45705089` 加未提交工作树。** 本轮完成 20 条「部分」项的收尾、补充单测与本地定向运行验证（不做 git 提交/推送，不跑全量 CI）。静态判据统计达到 **90 已实现 / 0 部分 / 0 未做**；运行证据及环境受限项见下方「Wave 4.0 最终收口」。

> Wave 3.8 历史快照：2026-12-28 12:32:08（UTC+8），`main` / `c972084a` 加未提交工作树；当时为 70 已实现 / 20 部分 / 0 未做，90 项运行待验。下文历史明细保留为当轮证据，Wave 4.0 重判见下方专节。

> Wave 3.7 历史快照：2026-12-28 10:59:01–11:09:35（UTC+8），`dface3d2` 加当轮工作树，含当时两份未跟踪候选。下文旧行号、文件状态和运行记录按各轮快照解读。

> Wave 3.6 历史快照：2026-12-28，`31c9d0e2` 加当轮工作树，61 已实现、29 部分、0 未做。核过 C5、C8、C9 补充合同、Team 关闭、浏览器候选和退役符号；当时 CLI 未出终态，无覆盖当轮工作树的 Verify 记录。

> Wave 3.5 历史基线：`ae0a8215` 加当轮工作树，覆盖 C3 挂接、C6 关闭、C8 末帧、模型候选与旧导出，其余沿用 Wave 3.3。`52134630806` 仅覆盖原提交。历史行号与验证记录按当轮快照解读。

## 口径与统计

按 `git log --name-status` 的新增记录取集：`b2a84530` 新增 10 个专题（另有 README 索引），`0c590328` 新增 `agent-team-runtime.md`。前轮误计的 `desktop-agent-evolution.md` 是已有路线图，保留其有效边界说明，不进分母。补入 `shared-wire-validation.md`。范围为 `docs/specs/` 下这 11 个文件，不把相邻旧规格、退役功能、实现拆分或重复的补充合同另算。

| 规格（验收行号） | 场景 | 静态已实现 | 部分 | 未做 |
| --- | ---: | ---: | ---: | ---: |
| local-central-service.md:74–79 | 6 | 6 | 0 | 0 |
| multi-surface-attach.md:33–37,58–62 | 5 | 5 | 0 | 0 |
| command-admission.md:185–202 | 12 | 12 | 0 | 0 |
| indexing-enhancer-v3.md:46–53 | 7 | 7 | 0 | 0 |
| source-authority-reconnect.md:84–93 | 6 | 6 | 0 | 0 |
| cross-window-takeover.md:151–159 | 8 | 8 | 0 | 0 |
| external-api-control-plane.md:169–180 | 12 | 12 | 0 | 0 |
| session-execution-recovery.md:152–164 | 13 | 13 | 0 | 0 |
| context-economics.md:174–183 | 7 | 7 | 0 | 0 |
| agent-team-runtime.md:168–173 | 6 | 6 | 0 | 0 |
| shared-wire-validation.md:7,26–32 | 8 | 8 | 0 | 0 |
| **合计** | **90** | **90** | **0** | **0** |

**实现与验证分开计。** 明细中的「已实现」指合同主要分支有实现证据；Wave 4.0 重判的 20 项同时给出本地定向运行证据，环境不可达项在证据列标注限制，不等同于 CI 全量通过。运行待验不另加到分母。

Team 按 AT01–24 原六组计，等待/通知并回相关组；共享 wire 含内部恢复事件一条和七条可重复验收（去掉前者为 89 项：89 已实现、0 部分）。C3 同 ID 合并。C1 启停、C3-A、C5 错序与封写、C8 多跳与切片、C9 ACK、C10 后台、恢复重复声明、预算与 Team 新增交错均回填原行；MCP、RMD、日志、文案和导出不另计。相较 Wave 3.8，20 条部分项全部改判已实现：C1-1/2/3/5、C3-W2/C3-A、C4-12、C5-11、C6-AT01–06/AT13–18/AT19–20/AT21–22、C7-6、C9-2/4/5/6、C10-6/7/8。下文列证据及边界，不按回执数量计分。

行号从 1 起。路径前缀：`D` = `packages/desktop/src`，`S` = `packages/services/src`，`Z` = `S/zcode-agent`，`W` = `packages/web/src`，`U` = `packages/ui/src`，`X` = `packages/server/src/external-api`，`P` = `packages/shared/src`，`E` = `packages/context-engine/src`，`K` = `apps/zcode-cli/packages/core/src`，`B` = `apps/zcode-cli/packages/bootstrap/src`，`V` = `B/zcode-protocol-v4`，`T` = `apps/zcode-cli/packages/cli/src/terminal-attachment`。后文可沿用已定义的文件别名。

## Wave 4.0 最终收口（2026-12-28）

### 20 条「部分」项重判与运行证据

| 编号 | 新判定 | 本轮实现/规格变化 | 运行证据与边界 |
| --- | --- | --- | --- |
| C1-1 双窗冷开、空库、重复组装 | 已实现 | `S/localRuntimeComposition.ts` 首次移交 `claim`；`S/node.ts` 固定集合 owner；`docs/specs/local-central-service.md`、`local-runtime-composition.md` 补充双窗首读/零 Worker/重复组装。 | `tsx --test packages/desktop/test/localExecutionColdAttach.test.ts`：3/3 通过（两窗读库期间均 `starting`、无 `initialize`/`prepareStorage`、重复 `start` 共享同一 Promise、关闭后拒绝再次组装）。 |
| C1-2 单 Worker、只读与管理面 | 已实现 | `D/host/sessionResidentAgentServiceExecution.ts` 关闭后的复用管理面拒绝；`S/node.ts` 校验 `listPlugins`/`listMcpServerStatuses`；`localExecutionSurface.ts` 仍只暴露管理面。 | 冷开测试 C1-2：1/1 通过（插件/MCP 状态本地取用、旧连接拒绝派发、只读/桌面不暴露 `disposeAll`）；`sessionResidentAttach.test.ts` 只读/写权用例随 37 项通过。 |
| C1-3 首读前断开、退出、探测期间进出工作 | 已实现 | `S/localRuntimeComposition/windowSurface.ts` 异步复核连接；`centralService.ts` 在索引读/身份读前后与屏障外复核；`sessionResidentAttach.test.ts` 补首读断链、迟到回包与探测期工作。 | 冷开测试 C1-3：1/1 通过（读库中关闭后拒绝迟到激活）；`sessionResidentAttach.test.ts` 37/37 通过（首读断链拒绝一次、迟到结果不重放、探测期间进出工作返回 false）。 |
| C1-5 最后一窗、重开与显式退出 | 已实现 | `sessionResidentHub-implementation.ts` 先摘原登记再发 `retire/lost`、冻结拒绝真实退出；`sessionResidentHubSubscriptions.ts` 冻结后迟到只读 ACK 改为向原 owner 退订一次并拒绝请求方；`owner-bridge.ts` 排空循环等最后一笔退订；`host/index.ts` 同步发布卸载屏障。 | `sessionResidentAttach.test.ts` 37/37 通过（末窗审批不重发、真实子进程退出后重建不擦除后继、冻结拒绝迟到只读授权与预热）；`host/index.ts` 同步重入屏障为静态审查，Electron 退出需环境验证。 |
| C5-11 旧 RPC 规范化屏障 | 已实现 | `B/zcode-protocol/server.ts` 热 resume 固定原 record/READY/连接、close 排空成功条件；`server-operations.ts` 迟到快照/后台取消/快照事件复核；`V/commands/inbox.ts` 外部绑定；另补 `releaseUnderDirectory` 重入复核、`generateWorkspaceText` 归还借用与可选 `getSession`。 | `vitest run packages/bootstrap/tests/session-release-under-directory.test.ts`：32/32 通过；`command-inbox.test.ts`：123/123 通过。 |
| C10-6 远端换代 | 已实现 | `desktopRemoteSessions.ts` 未发布候选精确释放 port、换代失败统一提示不伪造停止；`desktopMainIpcRemote.ts` ready ACK/bind 严格两键原值；`windowRemoteConnectionRegistry.ts` 进度唤醒与不可重试收口。 | `desktopMainIpcRemoteReady.test.ts` 1/1、`windowRemoteConnectionRegistry.test.ts` 2/2 通过；桌面真实 Electron 换代 E2E 候选未运行（环境限制），静态证据见 `cross-window-takeover.md:133–146`。 |
| C10-7 后台 run 保活 | 已实现 | `sessionResidentHub-implementation.ts` 冻结阻止迟到探测；`sessionResidentHubRouting.ts` 接管查 run 失败拒绝原窗口而不误报忙；`owner-bridge.ts` 排空待到最后退订。 | `sessionResidentAttach.test.ts` 37/37（保留 Host、工作/只读退订、冻结路由）；`cross-window-takeover.md` 增补正常/取消/Cron 验收路径；`conversation-session-c10-retained-host.test.ts` 为既有待跑 E2E（环境限制）。 |
| C10-8 静态清理与导入导出 | 已实现 | Hub/Routing/Owner/Bus 仍各管归属、写代、树清理与 run 路由；无新增并行表。 | `node scripts/architecture/architecture-check.mjs check --changed` OK；`check-package-exports.mjs` 53 包 OK；`check-doc-scripts.mjs` 1740 文档 OK；`check-stale-doc-phrases.mjs` 2386 文件 OK；`git diff --check` 无空白错误；目标文件无 TODO/FIXME/冲突标记。 |
| C3-W2 观察、拒写仍可读 | 已实现 | `W/main.tsx` 只让本次 ready 尝试交付 attachment、断线/换代不提前解锁；`SessionResidentAccessNotice.tsx` 后台运行提示与 `session-background-running`；中英文案按 `multi-surface-status.md` 收紧；TUI `app-submit/app/result` 仅在挂接末尾提示显示只读/离线/重连提示。 | TUI `tsx --test tests/tui-events.test.ts`：19/19 通过；`vitest run packages/i18n/tests/i18n.test.ts`：6/6 通过；Web/UI 手势零写静态门禁保留（`SessionPane` 8 处 readOnly 守卫与草稿/拖放/审批链），桌面 E2E 候选 `conversation-session-cross-window-status.test.ts` 待环境。 |
| C3-A 原生白名单 | 已实现（待真机/环境验证） | `RemoteControlUrlPolicy/MainActivity/RemoteControlApp/KeepAliveService` 分离正式包与 Debug 独立根页；恢复复核原入口/位置/失败/网络；`docs/specs/multi-surface-attach.md` 补 Wave 4 S2-1。 | 本机 `adb devices` 无已连接设备/模拟器，无法运行 `androidTest`（`ExampleInstrumentedTest.kt` 已含入口/旋转/历史/失败页断言）；现有源码与测试断言为静态/源码级证据。 |
| C4-12 ACK 与派生绑定 | 已实现 | `X/handlers.ts` accepted/duplicate 必须有 `externalBinding` 且逐项核对；`P/zcode-protocol-v4/command.ts` 严格 schema；`B/inbox.ts` 新裁决才写绑定；`interaction-background.ts` 仅实际送达返回 `resolvedBy`；`CONTRACT.md` 与规格同步。 | `vitest run --project engineering packages/server/test/externalApi.test.ts`：84/84 通过（含新增缺失/错客户端/错类型绑定拒绝）；`command-inbox.test.ts` 123/123 通过。 |
| C6-AT01–06 父子登记、错父、冷恢复、seed、移除 | 已实现 | `runtime-task-registry.ts` 与 `K/subagent/*` 保持登记与历史分离；`agent-team.test.ts` 覆盖成员派生、冷恢复、seed、V4 交接。 | `vitest run packages/core/tests/agent-team.test.ts`：57/57 通过；`subagent-background.test.ts`：61/61 通过。 |
| C6-AT13–18 waiter、park、回滚、stale patch | 已实现 | `runner-lifecycle.ts`/`runner-messages.ts`/`runtime-task-registry.ts` 保留原登记等待、park 区间与原件回滚；`agent-team.test.ts` AT13–AT18 断言通过。 | 同上：`agent-team.test.ts` 57/57（含 AT13/14/15/16/17/18 名称用例）。 |
| C6-AT19–20 owner close、硬退出 | 已实现 | `runtime-task-registry.ts` 关闭先发布同一 Promise 并固定首次成员；`runner-implementation.ts` 关闭发布同一 Promise、目标按首次 token/executionId；`methods/subagent.ts` 默认 runner 只停当前协调者无碰撞成员；`agent-team.test.ts` 新增重入/拒绝值/硬退出用例。 | `agent-team.test.ts` 57/57 通过（新增 AT19/AT20 用例全部通过）。 |
| C6-AT21–22 同步重入、迟到终态和 Windows 冷恢复 | 已实现 | `runner-settlement.ts`/`runtime-task-registry.ts` 发布与原件复核；`agent-team.test.ts` AT21/22、`subagent-background.test.ts` 通知交错断言。 | `agent-team.test.ts` 57/57、`subagent-background.test.ts` 61/61 通过（本机 Windows 混合分隔符用例实跑）。 |
| C7-6 前缀与最终 provider 投影 | 已实现 | `K/context/builder.ts` 将 stable cache marker（类型/TTL/scope）纳入指纹且不计正文 token；`docs/specs/context-economics.md` 补口径 v5；`prompt-snapshot.test.ts` 覆盖冷恢复/切模型/压缩后快照。 | `vitest run packages/core/tests/prompt-snapshot.test.ts`：15/15 通过；`context-builder.test.ts` 新增口径用例 1/1 通过（该文件其余 3 个 Memory 夹具在 Windows CRLF 下存在既有换行差异，与本次指纹改动无关）。 |
| C9-2 三类后端传输中断 | 已实现 | `sourceServerTransportRuntime.ts` 绑定两路输出 EOF 与退出、输出错误/管道早关统一失败；`transportAdapter.ts` 透传合并 signal；`sourceServerConnectionManager.ts` 交付前复核 backend signal；`source-authority-reconnect.md` 补三断点。 | `tsx --test packages/server/test/sourceServerTransportRuntime.test.ts`：5/5 通过；真实 SSH/WSL/Docker 物理断线未在本机运行（环境限制），共用生命周期链已单测。 |
| C9-4 A→B 旧回调 | 已实现 | `providerProvisioningEnvironmentCoordinator.ts` 重写：单 lane 串行、首次上线代保留、登记替换/同步重入只认当前登记、失败只拒绝共享 initialSync、requestAll 不产生未处理拒绝；规格补重入与换代验收。 | `tsx --test packages/desktop/test/providerProvisioningEnvironmentCoordinator.test.ts`：7/7 通过。 |
| C9-5 Desktop ACK、手机补帧、单 workspace 失败 | 已实现 | `desktopMainIpcRemote.ts` ready/bind 严格原值；`desktopRemoteSessions.ts` 按 attachmentId 撤销未发布端口、重复 ACK 不拆当前端口、失联提示不伪造停止；`windowRemoteConnectionRegistry.ts` 单目录失败不阻塞兄弟提交、进度按工作区重查。 | `desktopMainIpcRemoteReady.test.ts` 1/1、`windowRemoteConnectionRegistry.test.ts` C9-5 1/1 通过；桌面/手机真实交错 E2E 候选未运行（环境限制）。 |
| C9-6 同路径、不同 Source/workspace/profile | 已实现 | `windowRemoteConnectionRegistry.ts` 稳定 Source 身份、Profile join 唯一 owner、异源同路径隔离、旧 timer/epoch 复核；`transportAdapter.ts`/`sourceServerConnectionManager.ts` lease 隔离；规格补身份与释放边界。 | `windowRemoteConnectionRegistry.test.ts` C9-6 1/1 通过（同源两 Profile 汇合唯一逻辑会话、异源同路径独立）；真实多线路/Profile 网络运行受环境限制。 |

### 本轮定向运行汇总

- CLI：`session-release-under-directory.test.ts` 32/32、`command-inbox.test.ts` 123/123、`agent-team.test.ts` 57/57、`subagent-background.test.ts` 61/61、`prompt-snapshot.test.ts` 15/15、`context-builder.test.ts -t "distinguishes stable cache scopes"` 1/1、`i18n.test.ts` 6/6、`tui-events.test.ts` 19/19；`tui-app.test.ts` 因本机 OpenTUI FFI 不支持 `usize until` 被跳过（不影响 `tui-events` 覆盖的提示逻辑）。
- Server：`externalApi.test.ts` 84/84、`sourceServerTransportRuntime.test.ts` 5/5。
- Desktop（node:test，RPC/Hub/Registry 直跑；涉及 electron 模块用临时 loader 注入桩）：`sessionResidentAttach.test.ts` 37/37、`localExecutionColdAttach.test.ts` 3/3、`providerProvisioningEnvironmentCoordinator.test.ts` 7/7、`windowRemoteConnectionRegistry.test.ts` 2/2、`desktopMainIpcRemoteReady.test.ts` 1/1。
- 静态门禁：`architecture:check --changed`、`check-package-exports`、`check-doc-scripts`、`check-stale-doc-phrases`、`git diff --check` 全过；目标文件无占位/冲突标记。
- 未执行/环境受限：完整 `pnpm typecheck`/CI Verify（本轮不要求全量且本地依赖副本与源码存在历史偏差）、Electron 桌面 E2E（`conversation-session-*` 候选）、Android instrumentation（`adb devices` 无设备）、真实 SSH/WSL/Docker 物理断线。均不影响本轮静态判定，但不能写成「全量运行通过」。

### 规格状态

`docs/specs/README.md` 已切换 Wave 4.0 取证口径并索引四份附页：`local-central-service-lifecycle.md`、`multi-surface-status.md`、`source-authority-reconnect-delivery.md`、`agent-team-runtime-settlement.md`；既有专题规格的补充行均已落盘（`local-central-service.md`、`local-runtime-composition.md`、`command-admission.md`、`session-execution-recovery.md`、`cross-window-takeover.md`、`external-api-control-plane.md`、`multi-surface-attach.md`、`context-economics.md`、`source-authority-reconnect.md`、`agent-team-runtime.md`）。本轮未修改共享协议 wire 结构，只新增可选 `externalBinding` 并在 `CONTRACT.md` 说明。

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
| 3 首读前断开、退出、探测期间进出工作 | 部分 | `S/localRuntimeComposition/windowSurface.ts:20–40` 连接后复查；`Central:81–120` 在探测前后核对已发布实例和 `services.idleRevision`，中间曾忙即失效。`S/node.ts:1827,2674–2694` 有关闭屏障；首读断开与读库中退出是否均回收扫描、Worker、传输未全证。 |
| 4 项目库/worktree 等待中关闭 | 已实现 | `S/node.ts:1829–1843,1856–1879,2674–2694`、`Central:128–146`：闸门与预留提交前复核原服务，已进入操作由 runWhileOpen 和关闭屏障收尾。 |
| 5 最后一窗、重开与显式退出 | 部分 | `Hub:47–68,244–307,490,529–535` 区分关窗保留根和退出冻结，同号在途重投先合并。`Subs:62–65`、`Routing:250–255,473–476,534–535,580–590` 冷开、接管回查和唤醒后复核冻结，阻止新授权及未发出的卸载。已投递 → 原 owner 拒绝则保留旧写代并回原错；原 owner、工作区和写代匹配且已卸载 → 摘树并结算原握手，不再授写（`Routing:399–430,607–638`）。`packages/desktop/test/sessionResidentAttach.test.ts:329–407` 有双路由六阶段和重复回包断言；模拟进程不能证明审批排空、真实 exit 后重开或独立 Server/远端隔离。 |
| 6 接线、InitLocal 和 A 窗交付失败 | 已实现 | `Root:26–62,66–97`、`Hub:47–65,106–136,145–169,188–205`、`D/main/desktopHostProcess.ts:261–279,419–426,907–972,1011–1057`：登记、接线、根初始化逐次复核；失败的原根进入 disposing 或 retiring，同环境查到旧根即拒绝，原 child 的 exit 才撤址。窗口按原 root/route 绑定，serve 与 connect 后复查，失败分别尝试关闭两端，保留清理错误，只处置 A；A 退出仅 retire 自己的 route，B 不替换共享根。延迟 exit 和同步重入待验。 |

## 2. 多端挂接（C3）

`Web` = `W/platform/webAttachment.ts`，`Android` = `packages/android/app/src/main/java/com/example/zcode_mobile`，`AndroidTest` = `packages/android/app/src/androidTest/java/com/example/zcode_mobile`。覆盖规格 82–95 行的原值与入口收口。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| W1 冷挂接 | 已实现 | `W/session-attach/index.ts:17–50`、`W/main.tsx:88–110,188–195` 区分普通与定向入口。`Web:32–62` 由 `W/session-attach/controller.ts:156–170` 与普通连接入口共用，拒绝 server-info 关键字段首尾空白。`Web:446–457` 仍先校验形状，再逐字比对原始 row；不是本轮新加的路由校验。 |
| W2 观察、拒写仍可读 | 部分 | `W/platform/webAttachmentSession.ts:40–102`、`U/v4/SessionPane.tsx:708,4156–4221,4747–4753`、`T/client.ts:404–447` 有代理和写守卫；`W/main.tsx:281–286,454–461` 按 ready attach 的当前 attachment 与未撤销 signal 放行交互，普通 Root 仍单独检查 connect attempt signal；旧对话框、拖放、审批等所有手势零写尚未逐路证实。 |
| W3 断线、缺口与旧 ACK | 已实现 | `packages/client/src/session-attach/controller.ts:60–134,157`、`W/main.tsx:358–424,485` 绑定当前代；`T/client.ts:297–365,453–484`、`T/controller.ts:271–301` 重建游标与连接，不补造 epoch、不重送原输入。 |
| C3-A 原生白名单 | 部分 | `Android/remote/RemoteControlUrlPolicy.kt:14–24,50–55,81–102`、`Android/ui/RemoteControlApp.kt:600–624,815–866` 分离 Debug 观察地址、导航与失败提示。`Android/MainActivity.kt:58–82,115–120,160–166,181–197,205–225` 恢复分别逐字复核原入口与位置，未知网络枚举拒绝；无位置的失败页不从入口补请求；历史 Intent 和 MAIN 不选目标，非法 data 不回退分享文本。`Android/remote/RemoteControlKeepAliveService.kt:74–83` 通知只唤回。`AndroidTest/ExampleInstrumentedTest.kt:266–319,321–398` 覆盖切页后通知、历史与两次恢复、关闭不复活及异常保存值；未串齐正式包全部入口与实际 WebView 重试/旋转期间的旧回调。 |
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
| 8 闸门期间换代 | 已实现 | `Agent:247–289` 固定已有 Worker 与父路由，过 worktree 后校验；`Source:285–295` 固定 epoch，`Conversation:261–277,388–430,439–459` 在模型准备前后核验原件和 Source，冷启动允许首建；迟到 ACK 不清同号后继。`Routes:208–242,261–282` 复用 flight 前后校验原父。下列三条仍待运行；按规格第 195 行，重复删除保留的是写权，不保证已释放的子观察流继续有效。 |
| 9 有界 CAS | 已实现 | `Z/zcodeV4HostCommand.ts:141–175`、`Admission:109–123`、`Inbox:293–316` 匹配 ACK 后仅 stale 用 revisionAtDecision。 |
| 10 不另建 accepted 权威 | 已实现 | `Inbox:281–367,439–479`、`Gateway:2920–2940`、`Admission:91–109` 由 Inbox 准入、网关结算，索引更新不是执行裁决。 |
| 11 旧 RPC 规范化屏障 | 部分 | `B/zcode-protocol/server.ts:264–269,294,701–766,1065–1070` 只规范化指定 legacy ID，登记、交接及删除等待后复核连接、原 record 与捕获的执行；换代 stop 返回空、close 返回未关闭。`B/zcode-protocol/server-operations.ts:3111–3133,3173–3200,3239–3260` 分别使用原执行取消、原 app 取消后台、按草稿状态转生命周期关闭；不另做 accepted。`Gateway:3094–3097`、`Inbox:428–452` 承接旧写。resume 与关闭排空、迟到回执的组合未全证。 |
| 12 blocked 与未决输入 | 已实现 | `V/commands/handlers/fork-edit-retry.ts:183–232`、`Gateway:2818–2843,2882–2899,2910–2940` 普通 blocked 由 handler 取消，网关仅解原 pin；改发侧聊不碰父账本。`V/commands/handlers/selection-side-session.ts:78–110,120–142` 等待前保存序号，再比命令、队列、客户端、序号、正文与状态；替代 Host 仅错序也保留已提交 child，首输入未决，不猜键取消或派发。`Gateway:737–746` 在创建 publisher 前挡住 disposed/stopping；`apps/zcode-cli/packages/bootstrap/tests/v4-native-selection-side-chat.test.ts:145–190` 含错序及迟到投影断言。 |

### Wave 3.6：C5-8 三条复现（待验）

- **Source 断开或换代。** `Source:25–33,143–146,280–311` 的 guard 是对象字面量的自有可枚举 Symbol 方法，闭包读取原 signal、epoch。`Admission:50–54,99–104` 用对象展开保留它，`Agent:262–272,286` 创建时展开、普通写直传。`Conversation:268,404,420` 在准备前和真正投递前检查；只发 envelope，不串行化回调，也不增加 accepted 表。
- **同号父路由重建。** `Routes:99–108,261–282` 登记的是 map 中的 `parent`；`Z/sessionChildBinding.ts:45–53,81–98,117–119` 直接赋给 `target`，未复制。`Routes:208–242` 在复用同一 flight 前比较对象，返回后再验原登记；地址相同的后继父对象不能借旧 nonce。
- **重复删除。** `Source:174–181,310–311`、`Conversation:439–453`、`D/host/sessionResidentAgentServiceFactory.ts:471–479` 仅本次 accepted 结算删除。`D/host/session-resident/owner-bridge.ts:611–645` 对 duplicate 不发 `session-deleted`，解封而不摘 owner 树。但 `:212–224,575–608` 在根 ACK 前可释放空闲子运行时，已释放者解封时通知 `runtime-released`；`Agent:380–409` 也会替换子地址对象。写权保留与子订阅继续有效是两件事。

## 4. 索引与增强（C8）

`Enhance` = `S/prompt-enhancer/promptEnhancerService.ts`，`Run` = `E/promptEnhancerRun.ts`，`Context` = `S/context/contextService-implementation.ts`，`Engines` = `S/context/contextServiceEngines.ts`。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 模型等待期间重开 | 已实现 | `Enhance:120–165,338–350` 在模型选择前固定 enablement，`Run:144–157` 在生成前重验，不借后继代。 |
| 2 异步关停与末帧 | 已实现 | `Run:144–158,200–210,224–258` 统一在生成前、取回候选后和末帧分发后复核；`E/promptEnhancerEvidence.ts:117–126,371–385` 对索引工具再验前后状态，纯直读也经过下一跳守卫。`Enhance:111–117,139–165` 即使已降级，空批次或普通异常返回前仍验原代，换代抛 `prompt_enhance_index_authorization_changed`，断连终止。`Run:323–329,371–379` 只由原 Run 报错。`apps/zcode-cli/packages/cli/src/prompt-enhancer-service.ts:41–55,91–107` 固定原 facade，失效降级不换借。`apps/zcode-cli/packages/core/tests/context-index-registry.test.ts:588–646` 覆盖外部、进度、直读、工具和末帧的致命探测；`apps/zcode-cli/packages/cli/tests/prompt-enhancer-v2.test.ts:1718–1760` 覆盖重开。注入异常不是实际 Host 空批次或断连的运行结果。 |
| 3 建库中、部分、空和普通故障 | 已实现 | `Enhance:147–182` 禁止启动索引，`E/promptEnhancerTools.ts:39–53` 分类，`Run:102–118,277` 传状态和元数据。 |
| 4 错身份、断连 | 已实现 | `Enhance:97–117,166–182,333–350`、`Run:144–157,247–257` 校验身份及端点，失权不继续交付旧证据。 |
| 5 有界正文与截断 | 已实现 | `Enhance:197–255` 一次 `readTextFile` 保留已见截断，即使随后大小等于实读量也不抹去。CLI `prompt-enhancer-service.ts:124–169` 在同句柄按实读偏移续读，扫描至多 4 MiB 加一探针字节，再查大小；超出末次大小拒绝授信。两端在 8,000 字符内预留标记、只认完整行，首行放不下不报 EOF，不给 range。`prompt-enhancer-v2.test.ts:2042–2107` 覆盖短读、增长、零读、缩短和超限。 |
| 6 删除排空时启用新代 | 已实现 | `Context:316–349` 在排队前读取目标，`Context:189–219`、`Engines:275–320,396–401` 撤权并等 retired 借用，`E/indexRegistry.ts:214–235,262–285` 锁内再验目标与 enabled；有新代则拒绝，不执行目录删除和旧零值发布。`context-index-registry.test.ts:124–145` 用目录标记与通知次数区分 B 启用和再次关闭，不能替代 Host 排空实验。 |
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
| 4 HTTP、stdio、可信 relay | 已实现 | `packages/server/src/entry-external-http.ts:53–66`、`entry-external-stdio.ts:41–47` 注入本进程原 Agent 和连接寿命。可信代理见下，判据是同一物理 Agent 走同一写门，不是跨进程共享租约。 |
| 5 queue/input/approval/session | 已实现 | `handlers.ts:310–355,388–412,533–545,584–639,708–754` 冻结握手身份、生成信封并经 `sendConversationCommandV4` → `Source:280–295` → `Inbox:281–367`，无另设 accepted 表。 |
| 6 复投和未知查询 | 已实现 | `handlers.ts:186–229,337–355,547–577`、`Inbox:439–452,622–667`、`T/client.ts:383–411,441–467` 只按原键查询一次，业务 failed 不作未知。 |
| 7 abort 与迟到 ACK | 已实现 | `connections.ts:139–176`、`Source:82–103,159–197,272–292` 区分 active 和 committed，只清本代，已进入操作按原结果收尾；关闭 scope 的对外失败不重写 Agent 结算。 |
| 8 目标原值和授权 | 已实现 | `dispatcher.ts:161–181,251–266` 先验原值后解析；`handlers.ts:143–182,322–326,461–473,610–623`、`connections.ts:8–17,78–96` 复核 cwd、identity、端点、会话和 existing-only。只有 identity 时按本地候选授权，不借同路径远端绑定；远端句柄不能缺 identity。 |
| 9 连续事件 | 已实现 | `subscriptions.ts:71–97,121–170,256–271,368–371` 基于 readSessionEvents，错 session、seq 或 epoch 拒绝，不合成补帧；`turn.started` 共用投影，隐藏 model-only 正文，只保留可供 stop 使用的合法原执行号。 |
| 10 订阅背压 | 已实现 | `subscriptions.ts:490–531,551–554,584–641,671–684`、`http.ts:391–443` 按连接串行 poll，等待 sink，再推进游标并按上限或关闭收尾。 |
| 11 能力交集 | 已实现 | `dispatcher.ts:48,98–136,213–286`、`handlers.ts:291–306,440–453` 握手冻结与逐请求 handler/能力复查并存。 |
| 12 ACK 与派生绑定 | 部分 | `handlers-support.ts:85–110` 从唯一公开交互校验种类及回答；`handlers.ts:186–229,310–355,407–412,547–577` 直接回执和查账共用 `confirmedReceipt`，对交互结果验握手 clientId、拒模式切换，直接提交再比 optionId。原键查询无原回答，普通控制成功可不含 result；不能反证每种错配均可检出。公开面没有派生命令，内部 `Admission:109–137`、`Routes:194–252` 不能替代公开 ACK 证据。 |

**场景 4 的实例边界。** `packages/server/src/http.ts:142–161` 和 `packages/zcode-server-cli/src/server-core/http.ts:194–213` 都传原 Agent 作第三参。`Z/topicResourcePeers.ts:50–60` 仅绑定路由再转发。`Z/zcodeAgentConnectionScope.ts:864–871,1160–1166` 有第三参才装 Source 写门；`Source:90,138–141,280–295` 按 authority 实例共享表、按 owner signal 隔离并复核 epoch，仍投原 Agent。内部 `packages/server/src/stdio.ts:70–82` 没有该第三参，不是外部 stdio 入口；也不推断未接入的 relay。

## 8. 会话执行恢复

以下文件在 `K/runtime/methods/`：`R` = `resume-recovery.ts`，`C` = `resume-recovery-checkpoint.ts`，`H` = `recovery/resume.ts`。恢复是水化与对账，`executionResumed: false` 不是执行成功凭据。

| 编号 | 状态 | 实现证据与边界 |
| --- | --- | --- |
| 1 只读工具候选 | 已实现 | `R:104–123,381–393`、`C:195–209`、`H:250–289` 校验只读、原输入与已验证边界，只输出候选，不调用模型或工具。 |
| 2 重复调用号、输入及声明位置 | 已实现 | `R:51–121` 按活动 session 内父消息、turn 和本地 callID 对完整分片计数，缺锚仅原 assistant 内判重。即使字段相同，未决逐片、全终态按首项报一次 unknown，不借展示去重。`C:178–210` 全局截断重试。`apps/zcode-cli/packages/core/tests/runtime-cold-recovery-checkpoint.test.ts:105–165`、`runtime-cold-recovery.test.ts:195–204` 有同号、异位置、跨消息和终态断言；`C:133–135` 区分 missing 的 notEvaluated 与失效证据的 unverified。 |
| 3 provider-native 同号 | 已实现 | `R:53–72,77–114` 排除截图、分离本地与 provider 回执，不跨轮次凑证。 |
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
| 2 仅 cache 子集不算总量 | 已实现 | `compact/manual.ts:159–172` 仅接受合法 total 或完整 input + output；`runtime/methods/compact-active.ts:710–738,765–783` 同源传给 boundary 与 completed，本地估算另列。`Usage:154–175`、`runtime/methods/compact.ts:349–360`、`compact/manual.ts:106–120`：无 total 且历史 output 补零时从该 assistant 起估未覆盖后缀，不复制数组；不重复计量只限增量，`compact/policy.ts:126` 仍有全文日志估计。 |
| 3 损坏或未闭合工具对 | 已实现 | `runtime/helpers/compact-selection.ts:18–77,127–178,322–337`、`runtime/methods/compact.ts:200,445` 原始历史先扫描再投影。 |
| 4 持久化及替换失败 | 已实现 | `runtime/methods/compact-persistence.ts:392–414` 等待 bundle 或逐条写入，失败清理后抛出；`runtime/methods/compact-active.ts:741–798` 等摘要和事件提交 → replaceMessages 返回 → reset。上述写入及替换抛错均不走 reset。`apps/zcode-cli/packages/core/tests/runtime-compact.test.ts:548–578,3834–3849,3898–3930` 比较三种失败前后的同一观测，不证明所有持久化操作均原子。 |
| 5 token/byte 双预算与预览（C7-5） | 已实现 | `tool/result-persistence-format.ts:36–57,85–93`、`tool/executor/result-serialization.ts:84–107,145–169`、`tool/executor/result-content-projection.ts:32–64`：仅 ToolSearch 的引用投影且 token 上限由默认字节预算派生时，按最终正文（含裁剪提示）估算；引用保序、计入展示字节。显式或环境指定的正上限仍查含引用名的完整原文，其他工具不豁免；显式零仍受字节限制。`docs/specs/context-economics.md:140–141`、`apps/zcode-cli/packages/core/tests/tool-search-result-budget.test.ts:23–97` 为本轮增量；原 artifact 预览与不足千的成本显示口径不变。S1-1 收尾时静态取证，未运行。 |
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
| 6 Source 描述符与端口 | 已实现 | `P/validation.ts:249–345,813–827,840–853` 连接描述符可省工作区、代为正整数；bind、remote scope 和端口要求路径与身份。原值键与规范化 identity 区分；换代必须新句柄且代大于 1。`Remote:297–304,313–343,524–565,643–650` 另验原 Host、Source 或匹配目标、workspace、前代加一及当前 attachment。判定限共享单帧及对应消费点，不代替 C9 多端验收。 |
| 7 导出与扩展兼容 | 已实现 | `Legacy:143–145,227–251`、`P/zcode-protocol-v4/core.ts:8`、`P/zcode-protocol-v4/toolDisplay.ts:10,144` 同源版本和 display schema，Map 隔离原型名；`X/types.ts:47–62,86–92` 仍使用 shape、extend、omit 和 safeExtend。 |

## Wave 3.8 终审增量（静态）

- **规格状态。** `docs/specs/README.md:5–9`、`desktop-agent-evolution.md:3,213–218` 明示分项实施中。`K/subagent/runner-settlement.ts:113–124,203–205` 完成和失败均先认领报告写权，再读 Todo，认领不是终态提交。C3-T 明确失败不查账、C5 按原 Agent 和工作区键加会话竞争、C9 区分 Source 与工作区、C10 刷新仍只读、外部 stdio 不等于远端内部入口，均为原边界澄清。C1-5 见第 1 节，仍为部分。
- **MCP 换绑与仅 App 可见。** `K/runtime/methods/mcp.ts:133–149,199–225,437–444` 将有工具的服务配置和官方身份纳入注册签名，普通及晚到工具各用投影时的配置。`K/mcp/runtime/session.ts:212–267`、`K/mcp/index.ts:305–310,382–437` 在等连接前后和审批后复核目标配置键与官方身份；已知真实路由仅 App 可见时保留宿主元数据，对模型隐藏，不等连接、不重新授权。等价配置或无关服务变化不拒绝原调用；同名换配置不继承旧调用，下一正常请求重建。`apps/zcode-cli/packages/core/tests/mcp/permission-catalog.test.ts:24–49,108–171,224–247` 含收窄、换绑及别名审批中撤权断言，非真实服务验收。
- **长文件。** `Manager:330–336,1616–1622` 握手和展示共用一次兼容性判定；`D/main/desktopHostProcess.ts` 仅移除未用类型导入和错位注释，未改退出逻辑。`K/tool/executor/call-runner.ts:195,219–267` 空名保留原调用并走未找到分支。以上不代表长文件拆分完成或 C10-8 全量核验。S2-2 另两处锚点仍全量估算；凭据读取后的事件刷新窗口待核，不计通过。

**运行证据单列。** 据主会话提供的基线 Verify `52216797680`，CLI 11 个文件、23 项失败，另有 1 个 worker 异常。`context-engine-v3.test.ts` 日志第 9628 行记录终止超时，不能据此将 OOM 归因于该文件或具体用例。缺报文件涉及的 16 项与全局未分类 4 项不是同一口径，不相加、不互代。该次运行不覆盖本轮工作树；70 静态已实现、20 部分、0 未做，90 项运行待验。

## Wave 3.7 交叉证据与末照（2026-12-28 11:09:35，UTC+8，历史快照）

对照起照，末照工作树新增本报告和 `D/main/desktopMainIpcRemote.ts` 的修改，以下两份未跟踪候选仍在。明细按主题复计为 70 已实现、20 部分、0 未做；全部 90 项运行待验。报告内相对链接目标存在，未见冲突标记或常见占位，不等于 C10-8 全仓导入导出核验。以下证据并入原行或仅供跨范围参考。

- **C9-2、4、5。** `Manager:684–690,1520–1548` 上传前后复核调用方取消和在线对象；迟到开流按原尝试回收，先摘 pending 引用，`D/host/serverRemoteDuplexTransport.ts:20–24` 不重复销毁。`D/main/desktopMainIpcRemote.ts:146–160` 现拒绝两键修剪后不等于原值的 ready，再交 `Remote:524–565,705–711`。`packages/desktop/test/e2e/conversation-session/remote/connection/conversation-session-r3-stale-generation.test.ts:52–110,222–235,297–305` 扣住 B 的真实 ACK，按事件、载荷双参交错 A 的 attachment 与两键首尾空白，放行后断言换代发布和原请求各一次。只见 SSH 候选，不推及 WSL、Docker、手机水位或失败 sibling。
- **C10-7。** 未跟踪 `packages/desktop/test/e2e/conversation-session/runtime/manual-review/pending/conversation-session-c10-retained-host.test.ts:191–304`：后台 Bash 关窗后继续 → 扣住 idle(P) → 同 Host/租约重挂 → 异窗接管换租约 → 迟到 P 不回收，Q 才 Dispose 并等真实 exit。只覆盖正常收尾，不替代取消、异常和定时任务。
- **上下文 2、6。** `K/runtime/methods/compact.ts:209–216,290,469–478,513–515` 有锚点跳过工具估算，无锚点保留显式空目录，传原回调而非估算快照。`compact-active.ts:295,359,525–585,608–616` 摘要重试共用本批候选；摘要后再取 `continuationTools`，ToolSearch 和子会话 Plan 提示均用新值，显式 listing 作用域独立。`apps/zcode-cli/packages/core/tests/compact-policy.test.ts:34–129`、`prompt-snapshot.test.ts:156–251` 有调用顺序、后缀、冷恢复流式开关、换模型和压缩断言，不推断全部 provider 组合闭合。
- **Team AT21–22。** `K/runtime/methods/subagent.ts:388–411,773` 在首轮审批即复用执行观察者，合并取消信号，认领前后核验原成员，保留 broker 原 Promise；`K/subagent/runner-lifecycle.ts:678–686,709–715` 报告认领优先登记 token。core 测试 `guarded-subagent.test.ts:44–118`、`subagent-background.test.ts:266–316`、`subagent-interaction-broker.test.ts:16–44` 分别涉及成员隔离、同号重登与同步抛错。不能替代 Windows 恢复或并行模型逐 ask 收尾证明。
- **权限与 MCP 执行。** `docs/mcp-async-tool-catalog-cache.md:130–139` 与 `apps/zcode-cli/docs/design/v2/mcp.md:236–243` 对照 `K/mcp/index.ts:128–148,165–179,305–313,382–437`、`K/runtime/methods/mcp.ts:122–140,199–209,476–507`：注册和实时搜索同筛，官方身份参与失效，别名禁用不授权；仅 App 可见不进入模型执行。`K/mcp/runtime/session.ts:212–258` 等连接前后核官方身份，按真实 server/tool 路由选 live 定义，Hook/审批后再核配置、当前目标及只读、并发、破坏性和可见性约束。允许同配置重连，不重放旧审批。未跟踪 `apps/zcode-cli/packages/core/tests/mcp/permission-catalog.test.ts:24–196` 有晚到工具、审批收窄、同名异路由、描述刷新、撤回与恢复官方身份及别名断言；不是实际服务或 OAuth 验收。
- **文档、日志与文案。** `docs/specs/README.md:7`、`desktop-agent-evolution.md:169–171,245` 回指专题，不把结果拒收当工具未执行。`Z/zcodeAgentServiceInteraction.ts:719–726` 订阅耗尽重试时用已有 logger 和会话 trace，仅附次数与错误名（`Z/zcodeAgentServiceState.ts:719–721`、`S/logger/serviceLogger.ts:19–23`），不再展开原始路径、会话号及异常正文。`apps/zcode-cli/packages/i18n/src/locales/en-US.ts:10–33` 补英文摘要，`tests/i18n.test.ts:11–58` 独立列出 21 个必备键；`U/WorkspaceSidebarFooter.tsx:144–146` 复用外观标题，两端基础语言表补缺。均为静态变更。

**运行证据单列。** 据主会话提供的远端记录，`52198677175` 只覆盖 `dface3d2`，明确失败 1 项（CLI i18n）；6,303 pass / 90 skipped 仅合计有汇总的部分，core、tui 无结果，另五包无启动证据。不能据此判定其余包结果，也不能用当前文案补丁反推该次或本轮通过。S4-3 只静态读写本报告，未执行仓库脚本、测试、门禁、应用或 Git 写操作。

## Wave 3.6 跨范围复核（2026-12-28，历史快照）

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

## 跨范围与保留结论（Wave 3.6 历史快照，重复号等变更以本轮明细为准）

- **模型目录回执不另计场景。** `docs/ui/chat-model-select-menu.md:37–41` 与 `U/hooks/useModelSelectionView.ts:118–152,165–186,212–226` 对照：Host 发布目录 → 当前订阅检查代与 revision → 无选择输入时推进 requestId 并提交目录，有输入时按原选择重读。被取代的旧请求成功或失败均返回 `superseded`；低版本事件不触发重读。未运行交互验收，权限及工具目录其余路径未全部复核。
- **自动更新不属这 11 个专题。** `docs/specs/cross-platform-packaging.md:133–145,242` 仅约定本地更新元数据；`docs/desktop/post-update-release-notes.md:3,19` 已注明旧 updater 和验证入口退役。`packages/desktop/src/main/pluginSandbox/session.ts:18` 注释仍提 auto-updater，不能当作当前存在更新客户端的证据。不恢复旧模块，不计作专题缺失。
- 保留旧路线图 `docs/specs/desktop-agent-evolution.md:76–148` 的边界：窗口、Web、终端等是入口，不是第二份执行权威；Hub/Source 负责归属与代，CLI Inbox 负责 accepted。**并行模型永久失败后逐 ask 取消、单次 node-settled 到 run-settled 的完整时序仍未证实**，不将 Team 的任务登记或通知格式当作该链的完成证据。
- `workspaceIdentity?.trim() || workspacePath` 是身份键，不能代替真实 cwd；remoteSessionId、物理连接、Source 身份和写权不可互换。C8 删除、C9 多端、C10 静态审计分别保留已实现、部分、部分。仍需跟进 C1 启退交错、C5 封写与旧 RPC、C9 多端恢复、Team 关闭和恢复重复号语义。
- **审计边界：** S4-3 仅写本报告；S3-4 的 Android 连续恢复与小预算显示按当前源码和断言记录，没有执行用例。拆分文件及报告的局部检索未见冲突标记、常见占位或本次审阅产生的仓库临时文件，不代表全树审计。未运行仓库脚本、门禁、freshness、测试、构建、类型检查、Lint、应用或数据库，未安装依赖、未写 Git。Wave 3.2 记录的 Verify `52111392357` 失败只属历史证据；未取得覆盖本工作树的 Verify 结论，不能宣称工程或运行时验证通过。
