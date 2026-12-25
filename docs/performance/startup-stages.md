# 桌面启动阶段埋点（App ready → Host ready → Agent ready → 首帧 → 可输入）

> 对应路线图：`docs/specs/desktop-agent-evolution.md` §5 Wave 0.3。
> 实现：`packages/desktop/src/main/startupStageMetrics.ts`。本文件是读取与基线口径的唯一说明。

## 1. 五个阶段是谁在什么时候记的

所有阶段都由 **main 进程**统一记录，所以时间轴没有跨进程对时问题；时间戳本身就是 epoch ms。

| 阶段 | 含义 | 触发点 |
|---|---|---|
| `appReady` | Electron `app.whenReady` 回调入口（既有 T2） | `packages/desktop/src/main/index.ts` 的 `markMainLaunchAppReady()` 之后 |
| `hostReady` | 窗口 Host 完成本地数据库/服务初始化，此后才可能接受 attachment | `packages/desktop/src/main/desktopHostProcess.ts`，收到 `DatabaseStartupState.phase === "ready"` |
| `agentReady` | Agent 首次通过模型执行门禁（进程已在跑，但此前不能发 prompt） | 同文件，收到 `HostResponseTypes.AgentProcessReady` |
| `firstFrame` | 主窗口首帧可显示 | `packages/desktop/src/main/desktopWindowLifecycle.ts`，`ready-to-show` 与 `did-finish-load` 先到者 |
| `inputReady` | 主窗口 composer 输入框真正挂载 | 同文件，`did-finish-load` 后的一次性 DOM 探针（`data-testid="v4-composer-input"`） |

阶段只在**第一次达成**时写一行；多窗口、renderer reload、Host 重建都不会重复计数。
没有恢复 workspace 时 `agentReady` 可能整段缺失——缺失就是事实，不要补 0。

## 2. 日志行长什么样

每行一个 JSON，固定前缀 `[startup-stage] `，落在 main 日志文件里
（默认 `~/.zcode/v2/logs/YYYY-MM-DD.log`，E2E 用 `ZCODE_E2E_RUNTIME_LOG_DIR`）。

```text
[2026-12-26 09:31:02.113] [info] [pid:4124] [main] [startup-stage] {"launchId":"1766700000000","stage":"hostReady","at":1766700002340,"workspaceKey":"C:\\work\\app","sinceLaunchMs":2340,"durationMs":1640,"sincePreviousStageMs":1640,"previousStage":"appReady"}
```

字段口径：

| 字段 | 含义 |
|---|---|
| `launchId` | 本次进程创建时间（epoch ms），同一次启动的所有行共用；跨进程/跨窗口按它分组 |
| `stage` | `appReady` / `hostReady` / `agentReady` / `firstFrame` / `inputReady` |
| `at` | 阶段达成时刻（epoch ms） |
| `workspaceKey` | 工作区身份 key（`workspaceIdentity?.trim() \|\| workspacePath`）；与工作区无关的阶段为 `null` |
| `sinceLaunchMs` | 相对进程创建（`process.getCreationTime()`） |
| `durationMs` | **相对 `appReady`**；`appReady` 自己为 0。这是对外报基线的主口径 |
| `sincePreviousStageMs` | 与上一段（按达成顺序）的增量；第一段为 `null` |
| `previousStage` | 上一段的 stage 名；第一段为 `null` |

`durationMs` 非负：若某段早于 `appReady` 达成（只会出现在异常时序），按 0 记录而不是负数。

## 3. 怎么读

只看一次启动的全部五段：

```bash
grep "\[startup-stage\]" ~/.zcode/v2/logs/2026-12-26.log | grep "1766700000000"
```

只看某一阶段被拖长没有：

```bash
grep "\[startup-stage\]" ~/.zcode/v2/logs/2026-12-26.log | grep -E '"stage":"(agentReady|inputReady)"'
```

段间增量的意义：`sincePreviousStageMs` 回答“这一段花在哪”，`durationMs` 回答“距可以开始用还差多久”。
例如 `agentReady` 的 `durationMs` 大而 `firstFrame` 很小，说明瓶颈在 Agent 初始化而不是渲染。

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
- `ready-to-show` 在个别平台/远程会话下可能不触发，此时 `firstFrame` 由 `did-finish-load` 补记；
  补记时间略晚于真实首帧。
- 探针与记录之间有 IPC/事件循环延迟（同进程内几毫秒量级），不修正。
- 只观测主窗口（首窗）；后续窗口不再产生阶段行。
- 埋点只写既有 main 日志：无遥测后端、无同步 IO、无协议字段改动。单行成本是一次
  `JSON.stringify` + 一次日志入队，落在启动关键路径上的开销可忽略。
