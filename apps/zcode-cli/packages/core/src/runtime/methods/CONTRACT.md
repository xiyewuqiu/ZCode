# CLI Runtime 方法边界

`installAgentRuntimeMethods` 只安装明确列出的原型方法，调用时的 `this` 是同一个
`AgentRuntimeInternal`。`executeTurnCommand` 仍由 `trackResidencyBlockingWork` 包住。
子目录组织实现，不创建第二个 runtime、输入队列、租约表或会话模型选择。

`turn/index.ts`、`queue/index.ts`、`recovery/index.ts`、`compact/index.ts`、
`steering/index.ts` 和 `model/index.ts` 是方法安装器的域入口桶：它们只转发现有实现，
不持有运行状态、不复制算法，也不改变根级兼容入口。`helpers/turn/index.ts` 同样只转发
纯轮次转换 helper。`file-touch/index.ts` 继续是内存索引的实现 owner，`file-touch/runtime.ts`
继续是生命周期和 Runtime 注册入口。

工具并发的唯一实现仍在 `tool/executor/concurrency.ts` 与其 `concurrency/` 子目录，
由 `tool-result-settlement` 契约登记；不创建 `runtime/tool/concurrency` 平行实现或第二份协调器。

```text
桌面 continuous / 手机 replayable → 同一 CLI admission → runtimeCommandQueue
  → 前台执行（取消代、promotion lease）→ 预留 turn → 启动并冻结执行选择
  → 输入落库 → turn loop → 工具结算 → 安全边界消费 guide → 下次模型请求
  → 计费与完成边界 / 中断与错误 → 文件结算 → 释放本轮资源
```

- `queue/` 负责 prompt 接纳、可取消提交、检查分支代及前台执行。`runtime-command-queue.ts` 保留入队、排空与晋升的调用入口；`queue/promotion.ts` 在同一同步步完成晋升项出队和租约消费。过期取消句柄不得影响下一轮。
- `steering.ts` 仅列出 steering 方法；`steering/admission.ts` 接纳 active 和 deferred 输入。`steering/` 操作原有 pending、锁、预留与投影；行内消费只取 guide 子序列，遇到已预留项停止，逐条持久化后才交给历史和 drained 事件。
- `turn/command.ts` 管理单次命令生命周期，`turn/active.ts` 持有预留与活跃轮操作。`turn/loop.ts` 驱动 `turn/model-step.ts`；`turn/step-context.ts` 只声明本次请求的执行快照和流观测类型，不复制 `turn-loop-state.ts` 中的轮内请求状态。成功路径由 `turn/step-response.ts` 区分已执行的 provider 工具轮与当前调用，`turn/step-result.ts` 负责落库、完成事件、续写或转入 `turn-tools.ts`。提交阶段异常不进入请求重试，已结算调用不重新执行。
- `recovery/resume.ts` 负责打开与水化，`recovery/transcript.ts` 提取历史事实并同步标题，`recovery/context.ts` 恢复待办与目标，`recovery/steer-inputs.ts` 清理旧输入。`resume-recovery.ts` 是冷恢复对账入口，只使用打开会话时的快照，不重新接纳或重放。`recovery/model-step.ts` 处理请求失败及取消快照，执行选型退回先于同模型重试；流恢复沿用同一重试计数与锚点。异常和成功响应中的超窗都经 `recovery/context-exceeded.ts` 请求既有压缩方法。
- `model/` 创建本轮执行模型、发布选择、处理响应块和流式事件背压，不取代 `turn-model.ts` 的接纳顺序。`model/tool-input-buffer.ts` 按单请求和调用 ID 缓冲参数，复用同一个事件队列；`model/stream-finish.ts` 在队列排空、卡片收尾后判定结束原因。`model.ts` 仍负责最终媒体投影、请求与上下文观测；只有真实发送的请求产生对应的前缀指纹。
- `compact/bindings.ts` 只装配既有压缩方法和持久化方法。压缩策略仍由原实现决定；主循环仍按输入附件、压缩、请求公告、模型步骤的次序执行。
- 子域内部直接引用所需的 helper；`helpers/turn/` 只放无运行时状态的轮次转换，`helpers/index.ts` 明列兼容入口，不随内部文件新增导出而扩张。包级 `index.ts` 经 `runtime.ts` 具名转发 Runtime API，不导出方法安装器、运行时内部状态或执行器并发实现。

`model.ts` 仍超过 400 行：请求观测与 `using statusSink` 必须覆盖两种发送路径。后续拆分边界为流事件分派与单次响应块状态，先保持 provider 工具分轮、快照发布和队列排空顺序，再抽离事件循环；不把上下文组成或指纹状态搬入流式 helper。

回归参照 `runtime-command-queue`、`runtime-cancel-epoch`、`runtime-queue-auto-drain`、
`runtime-tool-loop`、`turn-execution-fallback` 和 `runtime-cold-recovery` 的 CLI 测试。关注抢占与停止的区别、
旧代事件隔离、失败轮输入保留、工具配对及恢复不重复执行。公开 API 与事件载荷不变。
