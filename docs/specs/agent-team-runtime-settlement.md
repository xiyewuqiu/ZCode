# Agent Team Runtime 收尾补充合同（AT19–AT22）

补充 [主规格](agent-team-runtime.md) §4、§6、§8。只约束 CLI Core；不改变共享协议、历史格式和执行权。任务、登记代、声明、终态与 waiter 仍只归 `RuntimeTaskRegistry`，child 清理句柄仍归原 Runtime。

## AT19–20 关闭和硬退出

```text
Runtime.closeOwnedWork 先发布本次 Promise → shutdown / 停前台
  → Team.bind.close 固定本次原登记 → Runner.close 停止、排空、释放 child
  → Team 复核原登记，残留 running → lost → 返回或抛出原错
硬退出（没有 close 回调）→ 新 Runtime 的活动委派索引 → metadata → 只读 history
```

- Runtime、Team 和 Runner 的同步重入及并发关闭共享各自本次 Promise。失败后可重试，不能在 abort、发布 killed 或 lost 的回调里再次枚举并关闭后继。默认 Runner 的停止和 Team 的残留收敛均只认原协调者、分支、无碰撞的活跃 Agent、执行号和登记 token；错父、非 Agent、旧分支及同号重登不入选。无 token 不据标量重试。
- owner 失败不跳过其余成员；若某条 lost 在发布前失败，重试仍只核验首次对象。只有 owner 失败时原样拒绝（含 `undefined`）；合并清理错误时原拒绝在首位，不展开 owner 自己的聚合错误。成功后不重复清理。
- 重启不补跑关闭。历史 running/parked 即使夹带结束时间也只能是 lost，无终态证据；同胞成功不补证。读取时同号登记或登记后移除均使旧读失效。读历史不登记、不发通知、不恢复执行权。

## AT21–22 发布交错和原件

```text
原代认领报告或 Stop → registry 发布 → 同步订阅者可能重登或切分支
  → 复核 → 同步入队 → 复核并标记 notified → 每条终态事件前复核
冷续接原件 → running（目录拼接可改变分隔符）→ 准备失败 → 仅原件可还原登记时的历史快照
```

- 终态发布不可撤销。报告、停止回执和父事件只交给仍匹配的登记、执行、状态和活动分支。首次事件期间换代或切分支时不再发送第二条；已入队的通知不重发。旧 Stop 的候选快照不能借同号新登记重新认领。原代 child 的撤销与真实排空不依赖父事件是否投递。
- Windows 混合分隔符不改变原件身份。回滚恢复登记时保存的原索引拼写、状态与时间；同路径副本、后改的字段、迟到回滚都不授予写权。冷占位重试仍须匹配原索引及父子作用域，不用路径等价代替登记证明。
- 计划仅传播同一 `taskId + executionId + generation` 的真实成功证据；冲突、失联、非法时间和过期依赖不得由已完成的中间节点绕过。计划不派发工作，也不另存状态。

验收源码：`apps/zcode-cli/packages/core/tests/agent-team.test.ts`（重入、重试、硬退出投影、混合路径原件、依赖证据）和 `apps/zcode-cli/packages/core/tests/subagent-background.test.ts`（真实 Runner 发布、队列和事件交错）。内存元数据场景不等于杀进程或 Windows 文件系统实测。
