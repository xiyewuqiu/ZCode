# 工作区代码索引服务

`context.ts` 是浏览器可加载的 `IContextService` 描述符入口。`index.ts` 为 Host 导出同一描述符、Node 工厂与增强器；`@zcode/services/context` 在 browser 条件下只映射到 `context.ts`，默认条件映射到 `index.ts`。`@zcode/services` 根入口只从它转出类型，避免 Renderer 加载文件监听和索引存储。跨包构建服务使用 `@zcode/services/node`。

```text
目标 Host + 工作区 → ContextService 同工作区生命周期命令链 → 索引根开关与授权代
  → 当前代引擎借用与监听 → 归还、退休、释放
  → 删除：准入时冻结目标 → 撤权 → 排空借用和摘要 → 原代复核、清盘并通知
```

引擎池内部的 `acquireEntry` 复核授权代并增加 `active` 后才调用业务回调；无论回调成功、同步抛错还是异步拒绝，都在 `finally` 中调用 `finishEntryUse` 归还借用。后台构建单独借用，直到构建结束才归还。

启用事实归所属 Host 索引根的注册表，完成代归索引引擎。状态读取不建库、不挂监听；仅显式启用放行。工作区按 `workspaceIdentity?.trim() || workspacePath` 隔离，路径操作用真实路径，连接代只关联当前请求。

验收：只读冷启动不改变启用状态；重复启用不重复监听；关闭保库，再启用后的新代不能被旧删除清理；旧监听、摘要和查询不得发布到后继。详见 [本地代码索引 v3](../../../../docs/specs/code-index-v3.md)。
