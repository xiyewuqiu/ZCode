# V4 命令子域合同

`commands/` 是 V4 命令的唯一原生执行子域。外部命令先进入本目录 `inbox.ts` 暴露的 `CommandInbox`，再由本目录的 executor 调用 handler；handler 只读取宿主注入的 `V4CommandCoreHost`，不创建第二份 session registry、accepted queue 或幂等账本。

```text
wire command → parent CommandInbox → admission / FIFO / idempotency
                                  → V4CommandExecutor → one native handler
                                  → core admission / durable fact → ACK
```

- `input-admission.ts`、`prompt-turn.ts` 和 `record-access.ts` 是命令组共用的横向原语；它们不拥有运行状态。
- `handlers/index.ts` 是唯一 handler 注册表；新 handler 必须只在这里注册，不能在 gateway 或 executor 维护平行分派表。
- `executor.ts` 只做目标复核、selection-side guard 和注入准入材料，不等待 projection 或客户端 ACK。
- `index.ts` 是本子域的显式公开桶。内部实现继续保留原文件路径，旧导入路径不被删除；桶内不使用 `export *`，避免同名 re-export 和类型重复。
- 命令的 wire schema、ACK 语义和跨重启事实以 `docs/v4-refactor/03-commands.md` 及 shared protocol schema 为准；本目录不复制 schema。

### 所有者与时序

```text
CommandInbox（准入/幂等唯一所有者）
  → executor（一次分派）
  → handler（调用 Core / host）
  → projection 或持久事实（派生结果）
```

`queued`、`started_turn`、`rejected` 和执行异常的边界由 Core admission 决定。命令层只能复用返回的 receipt，不用 controller、投影或本地计时器猜测 busy/idle，也不得把凭据写入持久 intent。
