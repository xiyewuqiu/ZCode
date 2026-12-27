# Dynamic workflow run service 子域合同

`dynamic-workflow-run-service/` 只拆分动态工作流运行服务的依赖类型、端口方法簇与只读 journal/session 查询面。运行状态、并发准入、resume 和 actor 生命周期仍由父级 `dynamic-workflow-run-service.ts` 与注入的 runtime owner 管理；私有方法模块不创建第二个 registry、escalation registry、补全队列或生命周期簿记。

- `dependencies.ts` 是服务装配的窄依赖合同，固定父 session 作用域，避免跨会话枚举或读取。
- `launch-methods.ts` 只负责 `submit` / `amend` / `resume` 的关闭闸门和 operation tracking，实际启动继续委托 `dynamic-workflow-run-submit.ts`。
- `control-methods.ts` 只负责 live run 的 `retuneConcurrency`、`fillHole`、`resolveQuestion`、`cancel`；这些方法不因 service close 增加额外拒绝分支。
- `observation-methods.ts` 只负责 `getTask`、`getScript`、`waitForTask`，继续使用 registry/journal 的既有事实源，并保留旧条目等待与外来终态留痕语义。
- `journal-reads.ts` 只从同一 journal 读取事件、产物和 workspace 节点，并复用既有有界分页与授权链。
- `session-reads.ts` 只读取同一父 session 的冷历史和 live registry；冷回放排除当前内存 run，避免重复喂入 reducer。
- `index.ts` 是显式私有桶；`app/index.ts` 不转发这些内部运行服务细节。

```text
create-app → DynamicWorkflowRunService（唯一运行 owner）
                         ├→ launch methods（入口门，委托 submit module）
                         ├→ control methods（live control，无新状态）
                         ├→ observation methods（registry + journal 观察）
                         ├→ journal reads（只读）
                         └→ session reads（父 session 范围内）
```

读面返回空集合只表示依赖没有可枚举事实，不表示成功启动或自动恢复。所有启动、取消、并发和常驻阻塞决策必须回到父服务/runtime；私有方法模块只能通过显式 context 借用父服务的状态引用。
