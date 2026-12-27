# Supervisor 生命周期

## 公开入口与依赖方向

- `index.ts` 是 CLI 侧 Supervisor 入口，集中导出 `Supervisor`、`SupervisorOptions`、`CoreLauncher` 和 `CrashBudget`；包级 `@zcode/server-cli/supervisor` 与根入口都只转发该目录入口，CLI 不再深导入 `supervisor.ts`。
- Supervisor 通过 `server-core/index.ts` 消费 Core 的条件停机协议；它不直接依赖 Core 的进程入口或 HTTP 实现，也不复制 Core 的活动计数。
- `updateIdle.ts` 只负责向当前 child 发起同代空闲证明；停止状态、generation、锁和 lifecycle operation 仍唯一归 `Supervisor` 所有。

CLI 按需加载 `supervisor/index.ts` 的 `Supervisor`，通过 `SupervisorOptions.launcher` 启动 Core。`start()`、`stop()`、`status()` 与既有 control 请求共用一个实例。Supervisor 持有 data-root 锁、当前 child 和 generation、崩溃预算与生命周期操作；任务清单只是 Core 报告的活动快照，不是输入队列、执行租约或空闲证明。

```text
合并启动 → 持锁恢复更新事务 → 读取 release → control 监听 → 拉起本代 Core → 本代 ready
非强制在线更新 → 探测本代空闲 → 同 child + generation + requestId 条件停止
  → 截止前收到匹配 ACK → 原进程正常 exit / close → 才可换版
Supervisor 正常停止 → 确认 Core 终态 → 写 stopped → 关闭 control → 释放锁
```

- 停止、更新、交接与卸载确认互斥；重复普通停止复用当前操作，其余冲突不排队。显式强制更新只跳过空闲证明，不允许停止换代后的 child。候选已可接单时，自动交接或非强制回滚要重新确认。
- 条件停止忙拒绝不追加普通停止；结果不明不得当作成功。普通停止即使已发强杀也必须等真实终态；未确认时保留锁和控制入口。发现根锁丢失则停止向该路径写快照，不清理后继的锁和控制端点。
- 验收：旧 child 的消息、终态和退避定时器不能改写新代；同一崩溃只计一次，更新期间不并发自动拉起。错代 ACK、仅有 ACK、先断连后 ACK 和非正常退出都不授权换版。见 [R2 生命周期及验收场景](../../../../docs/architecture/r2-server-cli-and-daemon.md)。
