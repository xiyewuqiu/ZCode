# 子代理成员等待：`await_members`（Wave 1.3）

状态：已实现（2026-12-26）。上位规格：`docs/specs/desktop-agent-evolution.md` §6 Wave 1.3。

## 1. 范围与可见性

| 项目 | 内容 |
| ---- | ---- |
| 入口 | 一个新工具 `await_members`：一次调用等 N 个成员（后台子代理 / 后台任务）到达终态 |
| 变更层 | `@zcode/contracts` 的工具 schema + `core/src/tool/handlers/` 的 handler 与注册 + `runtime/helpers/tool-allowlist.ts` 的结构性可见性 |
| 不做 | 不新增任务/状态存储；不新增事件类型；不改完成通知通道；不给子代理派发或嵌套等待能力 |

可见性沿用现有 `TaskOutput` / `Agent` 的 allowlist 语义（按 `taskType` 推导的结构性禁用 +
用户 `toolAllowlist` 收窄），不新增开关：

| taskType | 注册 | 理由 |
| -------- | ---- | ---- |
| 缺席（主会话） | 是 | 用户明确要求「等这几个成员」时，主会话本轮内等是合法用法 |
| `interactive` / `fork` / `selection_side_chat` / `workflow_parent` | 是 | 主会话形态；没有成员时调用只会返回 `unknown`，不产生副作用 |
| `workflow_child` / `nested_workflow_child` | 是 | actor 必须在本轮内交出结果，本轮结束后没有读完成通知的一方（与 `TaskOutput` 同一理由） |
| `subagent_child` | **否** | 子代理的 `subagents.enabled` 为 false，不会再派发子代理；给它「等成员」等于把嵌套等待当成能力开放出去 |

`toolAllowlist` 收窄与 `toolDisallowlist` 照旧生效：显式不在白名单里就不注册，显式禁用也禁用。
Explore 工具集的白名单里没有它，因此 Explore 子代理拿不到。

## 2. 输入契约

```ts
{
  members: string[];              // 必填，去重前上限 32；会话/任务 id
  timeoutMs?: number;             // 默认 30000，允许 100..600000
  mode?: "wait" | "background";   // 默认 "wait"
}
```

- `members`：来自 `Agent` 工具结果里的 `backgroundTaskId` / `agentId`，或后台 Bash 的
  `backgroundTaskId`。**去重**（保序、按 trim 后比较）；trim 后为空的项被丢弃，全部为空时返回
  可恢复失败而不是空等待。未知 id **不猜、不新建任务**：原样出现在输出里，`status: "unknown"`。
- `timeoutMs`：整次调用的挂钟预算，所有成员共享一份，不是每个成员各一份。低于下限直接由
  schema 拒绝（不允许 0 预算的伪等待）；上限对齐 `TaskOutput` 的 10 分钟。
- `mode`：`wait` 等结果；`background` 立即返回，交给既有完成通知通道。

## 3. 输出契约

```ts
{
  mode: "wait" | "background";
  accepted: boolean;   // background 恒为 true；wait 恒为 false
  timedOut: boolean;   // 仅 wait：有成员在预算内没到终态时为 true
  members: Array<{
    member: string;    // 调用方给的 id（trim 后的那份）
    status: "running" | "completed" | "failed" | "cancelled" | "killed" | "stopped" | "lost" | "unknown";
    title?: string;        // registry 的 description
    summary?: string;      // 终态结果的一行摘要（≤240 字，代理对安全截断）
    outputFile?: string;   // registry 的 outputFile
    error?: string;        // registry 的 error（≤2000 字）
    parked?: boolean;      // 非终态且 parked：在等自己的后台工作，不是卡住
  }>;
  message?: string;        // 可操作提示（未知 id / 超时 / 空 members）
}
```

- `status` 就是 `RuntimeTaskRegistry` 的真实状态闭集（`SubagentTaskStatus`）加 `unknown`；
  不新增、不映射、不折叠。
- 结果按 `members` 的调用顺序输出，形状固定：模型可以稳定解析，不需要读 XML 之外的旁证。
- `unknown` 的含义只有一个：本 runtime 的 registry 里没有这个 id。提示里说明「不要猜、不会新建」，
  并指出 id 的正确来源。
- `timedOut: true` 时仍返回已经终态成员的结果与仍在运行成员的最新状态（partial），不返回空。

## 4. 唯一事实源

| 事实 | 所有者 | 读者 |
| ---- | ------ | ---- |
| 成员/任务状态、终态、outputFile、description、parked | `RuntimeTaskRegistry`（`InMemoryRuntimeTaskRegistry`，每个 runtime 一份） | `await_members`、`TaskOutput`、完成通知、后台任务面板 |
| 等待注册 | `registry.waitForTerminal` 内部的 waiter 集合 | registry 自己（`register` / `update` / `remove` 时结算） |
| 完成通知 | 既有 runner 入队通道（`task-notification`） | 父会话下一轮输入 |

禁止第二套任务表、状态镜像、todo 复制或轮询缓存。工具**只读** registry：不写 `notified`、
不改任务状态、不注册任务。

## 5. 等待时序与清理

`wait` 是 promise 化的，不 sleep、不轮询：

```
模型: await_members(members=[a,b], mode=wait)
  │
  ├─ registry.get(a) 已终态 ────────────────────────► 直接投影，不注册 waiter
  └─ registry.get(b) 非终态 ──► waitForTerminal(b, signal=内部 controller)
                                     │
                     b 终态 register/update │        超时 / 调用方 abort
                                     ▼                    ▼
                            resolve(b, 终态快照)     controller.abort()
                                     │                    │
                                     └── Promise.all 结束 ◄┘
                                                  │
                 finally: clearTimeout + 移除调用方 abort listener + abort 残余 waiter
                                                  │
                        读 registry 现状 → 投影（timedOut / parked / unknown）
                                                  │
                              调用方 abort ? 抛 AbortError : 返回结果
```

- 超时与调用方取消复用同一个内部 `AbortController`。`waitForTerminal` 的 waiter 在 abort 时
  同步摘除自己（`removeWaiter`）并因 `{ once: true }` 摘掉自己的 abort listener，所以一次
  `abort()` 就清掉全部监听：**完成、超时、取消三条出口都不留 listener**。
- 外部 `AbortSignal` 只挂一个 listener，`finally` 里移除；handler 结束（无论返回还是抛错）后
  `getEventListeners(signal, "abort")` 必须为 0。
- 定时器只在 `finally` 清理，不跨调用残留。

## 6. 边界语义

| 场景 | 行为 |
| ---- | ---- |
| 全部成员已终态 | 立即返回，`timedOut: false`；不注册任何 waiter |
| 未知 id | 立即参与输出（`unknown`），不等待 |
| 重复 id | 去重，只输出一次 |
| 成员 parked | 状态仍是 `running`（`parked: true` 标出来）；继续等，直到它解除 parked 并终态 |
| 成员在等待期间被 `registry.remove` | waiter 结算为 undefined，输出 `unknown`（it 已不在 registry） |
| 预算耗尽 | `timedOut: true`，未终态成员按当前状态输出（通常 `running`），提示说明完成通知仍会到达 |
| 调用方 abort / 工具取消 | 抛 `AbortError`；不返回 partial（取消不是超时） |
| 本 runtime 没有 registry | `ConfigurationError`（装配错误，不是模型输入错误） |

`background` 模式不做任何等待：立即返回 `accepted: true` 与各成员**当前**状态。后续完成仍走
既有完成通知通道，**不新增事件类型**、不加轮询、不改 `notified`。

## 7. 与完成通知的关系

- `wait` 是状态屏障，不是投递认领：不把任务标成 `notified`，完成通知照旧会送达（它还带
  Wave 1.2 的车道快照与 ≤4000 字报告）。工具输出只有状态与一行摘要，用它替代通知会丢交接信息。
- `TaskOutput` 的 `notified` 认领语义保持不变，两条路径互不覆盖。

## 8. 验收

`apps/zcode-cli/packages/core/tests/await-members-tool.test.ts`：

- 全终态立即返回（零 waiter）+ 状态的真实闭集投影 + title/summary/outputFile。
- 超时 partial：终态成员照常返回、运行中成员 `running`、`timedOut: true`、提示可操作。
- `background`：立即返回 `accepted: true`；返回后 registry 仍可更新（完成通知通道不受影响），
  且不写 `notified`。
- 未知 id / 重复 id：去重、`unknown`、registry 条目数不变（没有新建任务）。
- abort：抛 `AbortError`，且调用方 signal 与内部 waiter 上都不留 listener。
- listener 清理：正常完成、超时、abort 三条出口分别断言 `getEventListeners(...) === 0`。
- 已是终态：不注册 waiter（不产生等待信号）。
- parked：`running + parked` 继续等待，解除后返回终态。
- 可见性：主会话注册；`subagent_child` 不注册；`workflow_child` / `nested_workflow_child` 注册。
- 模型面文本：`<await_members>` 块稳定、转义后不破坏块结构。

## 9. 不做

- 不引入 jcode 的 swarm 车道/软中断；本工具只等状态，不投递消息。
- 不做轮询式实现，也不为「等不到终态」加兜底分支。
- 不把 `await_members` 加进 `subagent_child`（嵌套等待不是本 Wave 的能力）。
