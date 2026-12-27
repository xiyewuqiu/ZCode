# 独立 CLI 会话控制适配器

`createCliSessionControlRuntime` 为一个可信 workspace 创建进程内 manager。它通过 `@zcode/session-control/cli` 提供八个动作，管理自己创建的根、请求回执与操作观察；输入队列仍归 Core。参见[会话工具设计](../../../../../../docs/architecture/zcode-app-control-design.md)。

## 身份与可见性

- 启动方先绑定 `control`，再用 `attachRoot` 登记借用的主根。只有确认 ID 原本不存在的新独立根才能标为 `new-independent-root`；`resume=false` 不足以证明来源。`unverified-history` 可作为调用方，不作为写目标。借用根的释放始终归启动方。
- 调用者必须已登记。写入和观察要求目标由本 manager 托管且来源已验证；校验 workspace 身份、解析后的绝对路径与本代授权 fence。创建使用绑定目录，不接受模型提供的 cwd。未知 owner 不触发恢复，不跨进程认领历史。
- `readAnyLocalSession` 只扩大列表和读取：先从本机库取至多 2000 个根，再按标题过滤、更新时间排序并分页；按 ID 可读子会话。未托管会话只报告 `unknown` 和 `readSession`。未授权全库读取时只列已验证根。正文先投影 active 分支并过滤隐藏消息，再分页提取 text，读取不启动 runtime。

## 请求与执行

```text
调用者 + 根引用 + requestId → 登记请求摘要与 Promise → 创建 / 分叉 / 写入
未初始化根 → app.sendInput(requireIdle) ─┐
已初始化根 → runtime.executeTurn → Core FIFO ─┴→ inputId / turn 事件与 completion → 观察结果
```

- 同一键和相同动作、参数复用原 Promise；改变意图报 `conflict`。默认保留 4096 个写请求，达到上限不淘汰回执。创建和分叉预留时计入已登记根与在途预留，默认上限 128；`attachRoot` 本身不做容量预留。回执不跨重启。
- 创建与首发分别报告。工厂结果不明仍保留预分配引用；分叉已提交但恢复失败仍报告 `created`。已登记根若初始化或持久化失败则只读。单次输入准入异常只令该操作 `unknown`，不永久禁写；原请求沿原身份对账，不能据此重发。
- 新根显式设为 `build`。分叉先拿 `idle-only` lease，排除运行中的后台任务和 `mode` 外的持久权限字段。边界须为成功回合最后一条稳定 assistant 消息，模式可为 `build` 或 `yolo`；已设置的持久模式必须与边界相同。提交后恢复新根，再显式切到 `build`，不沿用发起者的批准，不自动发送输入。可共用审批通道，不共享审批结果。
- 首发走 App 初始化，准备完成的根使用 Core FIFO，不进入独立 CLI 无消费者的 V4 deferred 队列。中断须匹配前台执行 ID。观察按 `commandId`（输入 ID）及会话、回合关联；`ModelError` 不是终态，缺少对应终态的正常 completion 记为 `unknown`。审批、问题使本次等待满足 `needs_attention`，不终结执行。
- 每个输入最多 100 个观察者，每个 feed 最多缓冲 64 项。溢出时发送 `invalidated` 并退订。取消观察只释放 feed，不停止目标。

## 关闭

```text
close → 封闭准入并中断已登记的自有根 → 等待在途写操作（含迟到工厂）
      → 逐根停止执行，并行清队列、取消后台任务、等待 completion → 关闭自有 App
      → 使观察失效、退订全部根 → 汇总清理异常
```

重复 `close()` 复用同一 Promise。启动方须在释放共享存储和 Provider 前等待关闭完成。
