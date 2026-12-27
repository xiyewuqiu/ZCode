# Dynamic workflow run service 子域合同

`dynamic-workflow-run-service/` 只拆分动态工作流运行服务的依赖类型与只读 journal/session 查询面。运行状态、并发准入、resume 和 actor 生命周期仍由父级 `dynamic-workflow-run-service.ts` 与注入的 runtime owner 管理；本目录不创建第二个 registry。

- `dependencies.ts` 是服务装配的窄依赖合同，固定父 session 作用域，避免跨会话枚举或读取。
- `journal-reads.ts` 只从同一 journal 读取事件、产物和 workspace 节点，并复用既有有界分页与授权链。
- `session-reads.ts` 只读取同一父 session 的冷历史和 live registry；冷回放排除当前内存 run，避免重复喂入 reducer。
- `index.ts` 是显式桶；`app/index.ts` 不转发这些内部运行服务细节。

```text
create-app → DynamicWorkflowRunService（唯一运行 owner）
                         ├→ journal reads（只读）
                         └→ session reads（父 session 范围内）
```

读面返回空集合只表示依赖没有可枚举事实，不表示成功启动或自动恢复。所有启动、取消、并发和常驻阻塞决策必须回到父服务/runtime。
