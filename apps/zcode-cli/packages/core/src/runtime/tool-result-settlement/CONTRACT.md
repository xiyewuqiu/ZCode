# 工具结果结算

登记既有 `settleToolResults` 边界，保留原方法路径与调用方式。契约复用方法类型，不增加执行器、状态副本或持久化步骤。结果进入历史后，按结果同步打会话能力标签（只读结果，经 `session-features` 契约；标签的 entry 写入由该模块异步排队，不进入本结算的等待链）。

```text
整批执行结果 → 同步写入两份 Runtime 历史 → 原有异步持久化与恢复锚点
```

- Runtime 仍是历史唯一所有者；调用方传入原 callID、工具声明和结果，不再次执行工具。
- DeferredToolCall 的包装标记随目标结果保存；模型投影与冷恢复继续使用原链路。
- 持久化失败不能留下仅有调用、没有结果的进程内历史；取消沿用现有整批收尾规则。
- 本次登记不改变桌面 continuous 或手机 replayable 投递。

## 执行器并发边界

准入规则见 `docs/specs/cli-tool-concurrency.md`。`tool/concurrency-policy.ts` 从工具声明解析逻辑资源，`tool/executor/concurrency.ts` 是执行器的准入入口。内部实现与不变量见 [并发契约](../../tool/executor/concurrency/CONTRACT.md)。调度计划、拿票和历史提交是三个不同的时点，不能由计划或返回顺序反推调用已执行。

运行时回归位于 `tests/runtime-tool-result-settlement.test.ts` 和 `tests/runtime-streaming-tool-part-identity.test.ts`。
