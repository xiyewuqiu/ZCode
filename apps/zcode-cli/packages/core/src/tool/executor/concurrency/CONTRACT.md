# 工具执行器并发准入

属于 `tool-result-settlement`，不是独立服务。调度器和执行器共享 `tool/concurrency-policy.ts` 的资源分类；执行器只从 `tool/executor/concurrency.ts` 取准入实现与类型。此目录不进入包级入口或共享协议。

```text
executeToolSchedule → 相邻组独立性复核 → executeToolBatch → 有限 worker
  → 按批快照工作区和模型 → coordinator 一次发放资源、模型、批次额度
  → 复核实际 entry（换槽先归还整票）→ 执行与结果结算均结束 → 幂等还票
```

- `planning.ts` 按注册表正名、权限声明和可用的 Deferred 目标预判资源；计划与运行时复核共用一个解析函数。只读组能否重叠仍以原依赖、审批、终态与资源屏障为准，`batch_start` 不表示拿到票。
- `concurrency.ts` 选择 executor 本地或工作区协调器，按批冻结身份而非冻结工作区协调器引用。`coordinator.ts` 是在飞数、等待区、轮转和高水位的唯一所有者，不保存会话或工具实现。
- `admission.ts` 的 `ToolCallAdmission` 只持有本次调用的票。取消待准入项不启动 handler，已启动调用的提前返回不代表 handler 退出。`batch-runner.ts` 负责派发、撤销同批等待与按原序收集结果，不复制计数。

验收依据：`docs/specs/cli-tool-concurrency.md`，core `tests/tool-concurrency.test.ts` 与 `tests/runtime-tool-loop.test.ts`。关注同模型跨资源限额、跨模型写互斥、别名换槽、取消后迟退与普通/流式调用共享预算。
