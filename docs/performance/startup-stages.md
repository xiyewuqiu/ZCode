# 桌面启动阶段埋点（App ready → Host ready → Agent ready → 首帧 → 可输入）

> 对应路线图：`docs/specs/desktop-agent-evolution.md` §4.1、§5 Wave 0.3。
> §1–5 为 `packages/desktop/src/main/startupStageMetrics.ts` 的进程基线；§6 为 Desktop Renderer 独立观测。两套时钟和达成条件不同，不互相补点。下文日志和基线 JSON 的数值仅示意格式，不是本次构建的实测结果。

## 1. 五个阶段是谁在什么时候记的

所有阶段都由 **main 进程**统一记录，所以时间轴没有跨进程对时问题；时间戳本身就是 epoch ms。

| 阶段 | 含义 | 触发点 |
|---|---|---|
| `appReady` | Electron `app.whenReady` 回调入口（既有 T2） | `packages/desktop/src/main/index.ts` 的 `markMainLaunchAppReady()` 之后 |
| `hostReady` | 窗口 Host 完成本地数据库/服务初始化，此后才可能接受 attachment | `packages/desktop/src/main/desktopHostProcess.ts`，收到 `DatabaseStartupState.phase === "ready"` |
| `agentReady` | Agent 首次通过模型执行门禁（进程已在跑，但此前不能发 prompt） | 同文件，收到 `HostResponseTypes.AgentProcessReady` |
| `firstFrame` | 主窗口首次可显示或加载完成通知（不是业务首帧） | `packages/desktop/src/main/desktopWindowLifecycle.ts`，`ready-to-show` 与 `did-finish-load` 先到者 |
| `inputReady` | 主窗口 composer 输入框已挂载（不是可交互） | 同文件，`did-finish-load` 后的一次性 DOM 探针（`data-testid="v4-composer-input"`） |

`desktopLaunchMarks.ts` 只在首次 `whenReady` 入口固定 T2。Main 记录器只读进程快照，不消费窗口首载资格；`appReady.at` 与传给 Renderer 的 T2 共用该值。进程时刻无效、逆序或观测时钟倒退时跳过该次通知，不占阶段名额。

阶段只在**第一次达成**时写一行；多窗口、renderer reload、Host 重建都不会重复计数。标题列举的不是强制执行顺序。
没有恢复 workspace 时 `agentReady` 可能整段缺失——缺失就是事实，不要补 0。

## 2. 日志行长什么样

每行一个 JSON，固定前缀 `[startup-stage] `，落在 main 日志文件里
（默认 `~/.zcode/v2/logs/YYYY-MM-DD.log`，E2E 用 `ZCODE_E2E_RUNTIME_LOG_DIR`）。

```text
[2026-12-26 09:31:02.113] [info] [pid:4124] [main] [startup-stage] {"launchId":"1766700000000","stage":"hostReady","at":1766700002340,"workspaceKey":null,"sinceLaunchMs":2340,"durationMs":1640,"sincePreviousStageMs":1640,"previousStage":"appReady"}
```

字段口径：

| 字段 | 含义 |
|---|---|
| `launchId` | 本次进程启动锚点（epoch ms），同一次启动的所有行共用；分组时结合 pid |
| `stage` | `appReady` / `hostReady` / `agentReady` / `firstFrame` / `inputReady` |
| `at` | 阶段达成时刻（epoch ms） |
| `workspaceKey` | 兼容旧行格式，Main 日志固定为 `null`；不采集工作区路径或身份 |
| `sinceLaunchMs` | 相对进程启动锚点（优先 `process.getCreationTime()`，退化时用 T1） |
| `durationMs` | **相对 `appReady`**；`appReady` 自己为 0。这是对外报基线的主口径 |
| `sincePreviousStageMs` | 与上一段（按达成顺序）的增量；第一段为 `null` |
| `previousStage` | 上一段的 stage 名；第一段为 `null` |

纯计算函数保留旧格式的非负截断；实际记录器不把逆序通知当作 0 毫秒样本。

## 3. 怎么读

只看一次启动的全部五段：

```bash
grep "\[startup-stage\]" ~/.zcode/v2/logs/2026-12-26.log | grep "1766700000000"
```

只看某一阶段被拖长没有：

```bash
grep "\[startup-stage\]" ~/.zcode/v2/logs/2026-12-26.log | grep -E '"stage":"(agentReady|inputReady)"'
```

`sincePreviousStageMs` 只表示两个已观测事件的间隔，`durationMs` 表示距 `appReady` 的时间。Host、Agent 和渲染可以并行；不能用事件先后推断阻塞关系，也不能把窗口可显示当作输入就绪。

## 4. CI 可记录的基线格式

基线是**同一台 runner、同一构建、冷启动 N 次**的中位数，按阶段给出。建议存成 JSON，
由流水线产出、评审时贴 PR 描述（本仓库当前没有自动写入基线的 job，别假装有）。

```json
{
  "schemaVersion": 1,
  "recordedAt": "2026-12-26",
  "platform": "win32-x64",
  "commit": "1c6f2786",
  "flavor": "packaged",
  "samples": 5,
  "unit": "ms",
  "stages": {
    "appReady": { "p50": 0, "p90": 0 },
    "hostReady": { "p50": 1640, "p90": 2100 },
    "agentReady": { "p50": 4200, "p90": 5600 },
    "firstFrame": { "p50": 1250, "p90": 1600 },
    "inputReady": { "p50": 4600, "p90": 6000 }
  },
  "missingStages": []
}
```

约定：

- 所有数值一律取 `durationMs`，单位毫秒，四舍五入到整数。
- `samples` 是参与统计的启动次数；少于 3 次不算基线。
- `missingStages` 显式列出本次没有出现的阶段（例如无 workspace 时的 `agentReady`），
  不允许用 0 或空值冒充。
- 同一份基线只对同一 `commit` + `flavor`（packaged / dev）+ `platform` 有效。

## 5. 已知边界

- `inputReady` 是主进程侧的一次性 DOM 探针（`MutationObserver`，命中即断开，15s 超时静默放弃），
  不是 renderer 主动上报。它证明“输入框已挂载”，不证明“模型已就绪可发送”。
- `ready-to-show` 在个别平台/远程会话下可能不触发，`did-finish-load` 与实际业务首帧没有确定先后。
- 探针与记录之间有 IPC/事件循环延迟，不估算或修正。
- `desktopLaunchMarks.ts` 取不到有效进程创建时间（含抛错、非正数、晚于 T1）时以模块执行时刻 T1 代替 T0。T0 与 T1 相等时不报 `processToMainMs`。Main 每次为 `loadWindow(index)` 生成 query 时，在四个时刻外只附带布尔值 `initialWindow`；首次请求即认领，加载失败也不转让。它只区分进程首载和后开窗口，不证明磁盘缓存、Host、CLI 或会话冷暖。
- Main 记录器按进程只认各阶段首次回调；多窗竞争不能据此判定来自同一文档。Main 旧格式的 `workspaceKey` 可能含路径，不得把原始日志整行转入性能产物。
- 记录器先固定时刻、去重及不可变样本，下一轮事件循环才交给既有 Main 日志，不在通知栈里等待输出。日志队列满时有同步兜底，立即退出时未提交的样本可缺失。无新增网络上报。

## 6. Desktop Renderer 本地采样

`main.tsx` 每个文档只安装一次 React 根、消息入口、首状态定时器与启动快照请求。热更新不重复消费转移的端口。`DatabaseStartupAdmission` 仍是唯一准入者；同一轮收到 ready 且能取出同代端口时直接渲染业务根，不再先提交一次数据库页。失败、重试、缺端口或错代仍走原来的数据库页。仅接收本窗口 preload 转移的端口；卸载时关闭未交付的本地和远端端口，已接管连接由 SDK 回收。业务根不接收第二个本地端口，重复通知不能关闭已接管的那一只。

`performanceTimelineCleanup.ts` 按业务文档持有一个观测器，提供只读快照 `window.__ZCODE_RENDERER_PERFORMANCE__`（版本 1）。重复初始化和开发热更新复用同一时钟、监听、样本序号与开发态 timeline 清理计时器；`pagehide` 终止本代，保留已完成的记录，不再启动观测。reload 产生新 `timeOrigin`。更新提示窗、Web 和手机不参与。读取不发 RPC，不依赖 React marks/measures；未发生的阶段缺项，不补 0。

```text
Main T0–T3 → Renderer T4 → 首次 React effect 通知（T5，可早于或晚于端口准入）
                     └→ 同代 DB ready + ServicePort → 本地连接建成 → SDK Initialize
                                                    └→ 业务根 effect + 启动壳放行 → 前台帧探测
                                                                                 ├→ 同一业务节点跨帧复核
                                                                                 └→ 可编辑且可命中
业务根内可信 composer input → 首次实际输入事件（不由探测结果推算）
每条已注册连接 → 实际前台 subscribeConversationV4 发起 → 同代 ACK / 拒绝 → 有界样本
                              └→ 换绑、重启、停止、同目标新请求、pagehide → 旧结果丢弃
```

- `startup` 中的文档时刻以当前文档 `performance.timeOrigin` 为零点。`rendererStartMs` 是入口执行，不含后续探针安装；`reactCommitMs` 是首次 React effect 通知，可能还是数据库页；`businessCommitMs` 是业务根首次 effect 通知，仍可能显示 loading。二者都不是浏览器 paint。`firstPaintMs` 和 `firstContentfulPaintMs` 只取实际 Paint Timing（含启动壳）。
- `hostAttachedMs` 只认同代准入并建成本地连接；`serviceReadyMs` 则以 SDK 本地连接实际进入 `ready` 为准，不代表 hello、Agent 或模型可用。只有正常导航且 T0–T4 有序才取 `loadUrlToRendererMs`；仅显式 `initialWindow: true` 才取 `processToMainMs`、`mainToAppReadyMs`、`appReadyToLoadUrlMs` 与 `appReadyToFirstFrameMs`、`appReadyToInputReadyMs`。后开窗口、无首载标志的旧 query 不算冷启。reload、历史导航不使用任何 query 时刻；保留各自的文档、重挂和实际输入样本。
- 业务根首次 effect 后，启动壳尚未放行时只等 body 的 class；后台暂停 DOM 观察，恢复时重新采样。变化合并到同一待执行 rAF，不轮询。启动 loading、空壳、崩溃页和凭据恢复页不算业务内容。`firstFrameMs` 是连续两次前台 rAF 看到同一业务节点（工作区壳、设置或引导）的复核时刻，须有可见面积且视口内交集中心命中自身或子树，隐藏、脱离或换代后重新复核；这只证明有绘制机会，不是 GPU 呈现时间。
- `inputReadyMs` 从第一次看到可见业务内容的帧就独立检查，不等第二帧。只认窗口拥有焦点、所属业务面可见、实际可编辑且中心可命中的 `v4-composer-input`，排除隐藏、未验证、非活动、只读、禁用或遮挡状态，不要求已经聚焦编辑器，也不等于可发送。`firstComposerInputMs` 只记业务根已提交、启动壳已放行、前台焦点确在活动 composer 时的首个可信 `input` 事件处理时刻（可能来自粘贴或输入法），不读输入数据，不是按键延迟或首次发送；没有真实事件就缺项。这三个时刻不互补、不强制排序。
- 业务首帧与可编辑性都命中即释放 DOM 观察、布局监听和待执行帧；首次输入命中即移除其监听。未完成的启动观测在本地连接关闭、文档卸载或 T4 起满 30 秒时终止，回调也按单调时钟判期。启动截止不停止后续挂接观测。开发态只启用一个周期清理，卸载时撤销并做末次清理；该清理影响文档的 User Timing marks/measures，不清资源、导航或 paint 条目，生产态不清理。
- `sessionAttach` 只旁观已注册连接的前台 `subscribeConversationV4`、现有生命周期事件和 ACK，不额外订阅 RPC，不触碰帧流、重试、授权或业务错误。最近 64 个实际终态以文档内递增 `sequence` 区分，读取不消费、不重编号。观测失效、容量与字段规则见[挂接生命周期](../monitoring/session-open-telemetry.md#desktop-renderer-本地挂接生命周期)。
- 启动时刻由通知组件在 effect 入口直接交给观测器，先记时再通知启动壳；重复派发壳事件不产生样本。业务节点与编辑器候选仅在结构或标识变化时重新查询；每帧仍复核可见性、编辑状态和命中结果。真实输入须来自已放行的业务界面，不用脚本事件、焦点或输入内容推断。启动观测结束时读取最后一次有效 paint 并冻结启动字段，后续快照不能补入迟到的 paint。
- 快照不含 workspace、会话/订阅标识、地址、提示词、内容、凭据或原始错误。只在本地按需读取，不代表已有 ARMS 上报。

**读取出口**：桌面文档内读取 `window.__ZCODE_RENDERER_PERFORMANCE__`，其中 `startup` 只表示该文档，`sessionAttach` 只表示实际 RPC。开启 [Desktop E2E Reporting](../testing/desktop-e2e-reporting.md) 进程采样后，`e2e-reporting.ts` 只在采样开始和结束读取已加载的业务页，经过 `e2e-reporting-stats.ts` 白名单写入 `perf/process-samples-*.ndjson` 的 `windows[].rendererPerformance`，再按 worker、Main pid、窗口和 `timeOrigin` 去重，汇入 `summary.json` 的 `performance.processSamples.renderer`。`businessCommitMs`、`serviceReadyMs`、`firstComposerInputMs` 目前仅见于本地快照。`firstFrameMs`、`inputReadyMs` 统计所有已采到的文档；对比进程首载应使用 `appReadyToFirstFrameMs`、`appReadyToInputReadyMs`，不能用 Main 同名窗口事件或全部文档的分位数替代。后开窗口和 reload 的首载段缺项是预期行为。

## 7. Host 磁盘采样生命周期

```text
Host 单次准备 → 按路径登记 → 异步探测 → 封存前才可建立基线
                        └→ 同 scope 合并 → 每 2 秒串行采样 → stop → 只读终态摘要
```

沿用[数据库启动门禁](../desktop/database-migration-startup-gate-plan.md#磁盘观测和-arms)的单查询和最多 8 个 scope 限制。每次准备最多接受 8 条不同路径，即使合卷也不腾出路径名额。重复登记不重置基线。占用中跳过 tick；按登记路径串行复核目录设备，目录晚建或挂载变化后同卷可合并、异卷可分离。新卷首次读数晚于封存就只记余量，不沿用旧卷峰值。非法读数按探测失败处理，未知不补零。对外 `scopeId` 仅为本轮不透明标识，不从路径推导。

周期计时器不保活进程，启动后最多观察 60 分钟（与外部写锁等待预算同量级，只是观测上限）；到期将完整观测降为部分并停止，不取消数据库准备。停止即释放路径、回调和周期计时器，仅留终态摘要，迟到成功或失败不改写、不通知。通知异常不能打断启动。不读数据库内容。

**摘要出口**：`hostDatabaseStartup.ts` 将初次、周期和停止后的摘要交给 `DatabaseStartupCoordinator.updateDisk`，经既有 `DatabaseStartupState.disk` 快照透传；不并入 Renderer 性能快照，也不为采样单独写盘或上报。

## 8. 手工验收（待执行）

1. 分别让端口先到、ready 先到、错代和失败重试。只有同代才能进业务根，首个 React 通知不重复；延后 SDK Initialize 时连接建成不应补出 `serviceReadyMs`。
2. 保持启动壳、空业务根、错误页或窗口隐藏，确认无业务首帧；两帧间隐藏或替换节点后须重新复核。首个可见帧已有可编辑框时不人为增加一帧；只读和弹层遮挡时不记可输入，解除后再测。
3. 只挂载、脚本派发 `input` 均无实际输入记录。前台输入或粘贴两次只记第一次；快照不包含正文。对照 Paint Timing，不把壳的 paint、业务首帧、可输入或实际输入混成一项。
4. 重复执行入口、开发热更新、同窗 reload 和多窗分别核对根、快照请求、监听、清理周期和序号；超期、关闭或 `pagehide` 后迟到的回调无效。开发态卸载后无清理计时器，生产态的 marks/measures 保留。
5. 比对 Main 首行与 query 的 T2，重复回调不漂移；模拟无有效 T0 时缺少进程段，日志不含路径。重复派发壳事件不改变 effect 时刻。仅改变遮挡、只读或焦点状态时不重复遍历整棵树，切换业务节点仍需跨帧复核。
6. 用注入的探针重复登记路径、延后基线、合并同卷、切换卷，并在一次慢查询中停止采样。核对无并行查询、无跨卷峰值，停止前后摘要不受迟到结果或调用方修改快照影响。
7. 同进程连续打开两窗，再重载首窗并重挂保留的 Host。只有首窗首载有进程段，重载连 T3 段也没有；失焦、业务面被完全遮挡、两帧间同节点摘下再插入均不提前命中相应阶段。卸载未准入的页面、重复投递本地端口，确认未使用的端口关闭，已接管的连接由 SDK 回收。
8. 同卷连续登记超过 8 条路径，随后让部分路径换卷；验证内存和每轮查询数都有上限，合卷不吞掉仍在旧卷的路径。覆盖负数、非有限读数、回调异常及慢查询跨越采样截止，不出现伪造峰值、迟到通知或保活计时器。
