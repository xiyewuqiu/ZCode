# cli-file-touch：窄文件冲突告警

详见 `apps/zcode-cli/docs/design/v2/tool/file-touch-conflicts.md`，承接 `docs/specs/desktop-agent-evolution.md` §4.1。跨模块只经 `contract.ts`。

```text
registerRuntimeFileTouchSession → 注册本实例的生命周期（无 IO）
settleToolResults → noteFileTouchConflicts → 权限与范围复核 → FileTouchIndex.record
  → 本地 noteTouches / 异步发布最小元数据 → 其它 CLI 自己的 FileTouchIndex
  → 目标验证 → 合并窗口 / flush → steerTurn → queued 才确认
beginShutdown → 注销本实例；最后一个目标离开释放监听及计时器
```

- 索引只持有本 CLI 的 steer 入口和本次注册的本地触碰。外部事件不是授权、目标注册或远程控制命令，不能要求本机读某个任意路径。内存索引可单独用 `noteTouches` 描述已通过边界验证的本地事实。
- `record` 用于绑定工作区的结算；`mutations` 只接受已发生的变更，`readPaths` 只登记本地已有的读取证据。身份、实际 worktree、连接与当前执行器权限缺一不可。两端都验证范围和权限，不因共享而扩权。
- `FileTouchTarget.captureReadEvidence` 只返回针对当前条目的失效操作；索引不持有正文。获准的读可开启监听但不可发布信号。后续同文件他方写入先使旧读取证据失效，独立于告警范围、合并与确认；旧操作不能删掉重读后的新条目。
- 只提示后发生的写×写交集，排除自身、直接父子；目标重写清零该路径去重代。`sessionId` 替代注册以对象代和 source token 隔离，迟到的旧 steer 不会确认新代。拒绝/失败不确认、不重放到新轮；过期、注销、换绑和迟到回执不能污染新实例。`flush()` 返回成功入队的批次数，不是冲突数。
- 通道是短期提示：私有目录异步原子发布不可变元数据、监听补扫、按 TTL 清理，无数据库、无大锁。发布/消费/补扫有固定上限，超过时只停止跨进程广播，不截断范围或冒充整文件；故障降级不改变工具结果。同进程沿用短意图，跨进程仅传有限元数据。不对桌面或 Web 另建投递路径。

回归源码：`apps/zcode-cli/packages/core/tests/file-touch-{conflict,exchange}.test.ts`。
