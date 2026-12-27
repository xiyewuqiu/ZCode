# cli-file-touch：窄文件冲突告警

详见 `apps/zcode-cli/docs/design/v2/tool/file-touch-conflicts.md`，承接 `docs/specs/desktop-agent-evolution.md` §4.1。`contract.ts` 只声明工作区、目标、变更、冲突及索引接口，不引用实现。跨模块通过 `import type` 消费声明；`runtime.ts` 是唯一运行时公开入口，负责注册、结算及提供索引构造。`index.ts` 持有本 CLI 索引，`exchange.ts` 负责跨进程交换，二者均不对模块外公开。

```text
registerRuntimeFileTouchSession → 注册本实例的生命周期（无 IO）
settleToolResults → noteFileTouchConflicts → FileTouchIndex.record
  → 同步捕获本地读证据代 → 逐路径授权 → 合并同批写入 → 本地比较 / 异步发布元数据
  → 他方写入先撤旧读证据 → 按交集入批 → flush → 权限复核 → steerTurn
  → 同轮 queued → 再次复核目标与路径 → 仅确认有效项
beginShutdown → 注销本实例；最后一个目标离开释放监听及计时器
```

- 索引只持有本 CLI 的 steer 入口和本次注册的本地触碰。外部事件不是授权、目标注册或远程控制命令，不能要求本机读某个任意路径。内存索引可单独用 `noteTouches` 描述已通过边界验证的本地事实。
- `record` 用于绑定工作区的结算；`mutations` 只接受已发生的变更，`readPaths` 只登记本地已有的读取证据。身份、实际 worktree、连接与当前执行器权限缺一不可。两端都验证范围和权限，不因共享而扩权。
- `FileTouchTarget.captureReadEvidence` 只返回针对当前条目的失效操作；索引不持有正文。获准的读可开启监听但不可发布信号。后续同文件他方写入先使旧读取证据失效，独立于告警范围、合并与确认；旧操作不能删掉重读后的新条目。
- 只提示后发生的写×写交集，排除自身、直接父子；目标重写清零该路径去重代。`sessionId` 替代注册以对象代和 source token 隔离，迟到的旧 steer 不会确认新代。拒绝/失败不确认、不重放到新轮；过期、注销、换绑和迟到回执不能污染新实例。`flush()` 返回成功入队的批次数，不是冲突数。
- 通道是短期提示：私有目录异步原子发布不可变元数据、监听补扫、按 TTL 清理，无数据库、无大锁。发布/消费/补扫有固定上限，超过时只停止跨进程广播，不截断范围或冒充整文件；故障降级不改变工具结果。同进程沿用短意图，跨进程仅传有限元数据。不对桌面或 Web 另建投递路径。

`index.ts` 只导出索引类。`captureReadCandidates`、`invalidateReads` 和 `eligibleForDelivery` 仍由同一个 `FileTouchIndex` 调度，注册、编辑代和确认表不外移。`ranges.ts` 负责新侧行号、区间校验、合并与交集；`notice.ts` 只格式化告警并定义单批上限。`workspace.ts` 在本机解析绑定、路径和权限，`exchange.ts` 只负责已授权摘要的发布、监听与回收。区间和格式化的既有调用方仍从 `runtime.ts` 取 `intersectRanges` 和 `formatFileConflictNotice`，不直接依赖内部文件。

`index.ts` 仍超过 400 行，保留读证据代与确认表的原子更新。后续可按候选冲突比较、告警分批两个纯计算边界拆分，输入限于索引传入的快照，不向辅助模块下放注册表、确认写入或定时器。

回归源码：`apps/zcode-cli/packages/core/tests/file-touch-{conflict,exchange,settlement}.test.ts`。独立进程用例和生产调用使用同一个 `runtime.ts` 入口。
