# cli-file-touch：窄文件冲突告警

A 会话改过某个文件后，同工作目录的另一个会话又改了同一条区间时，A 会收到一条**窄告警**：
路径、重叠行区间、对方工具与 `intent`，不带 diff。规格与验收在
`docs/specs/desktop-agent-evolution.md` §6.2；对照实现是 jcode 的
`crates/jcode-app-core/src/server/file_touch_service.rs`。

```text
工具结果结算（settleToolResults）
  └→ noteFileTouchConflicts：只取带 fileMutations 的结果（写/改）
       └→ WorkspaceFileTouchIndex（按工作目录隔离，进程内）
            登记本会话触碰（路径 / 行区间 / 工具 / intent）
            比对其它会话在此前的触碰：区间相交且未告警过 → 加入合并窗口
              └→ flush（200ms 窗口或显式调用）：每个目标会话一条
                   └→ steerTurn(delivery:"guide", inputPresentation:"task_notification_steer")
```

不变量：

- 只登记写/改（`ToolExecutionResult.fileMutations`）；只读工具没有 mutation，索引里没有只读触碰。
- 只告警 mod×mod：两侧都有行区间且不相交时不报；任一侧无区间（整文件写）按相交处理。
- 同一对 `(目标会话, 路径, 修改方会话)` 只报一次；目标会话自己再改该路径时重置这条记录。
- 父/子会话之间不告警：上级已经能从工具结果看到下级的输出，再插一条只会干扰协作。
- 目标会话没有可 steer 的活跃轮时丢弃（记日志），不排队、不新起一轮。
- 一批结算内的多条冲突按目标会话合并成一条；跨结算由合并窗口合并。
- 索引是**进程内**的：覆盖父/子 agent 与并行子 agent；两个窗口各自一个 CLI 进程时彼此看不到，
  跨进程需要 Host 侧注册表（本模块未实现，见规格 §7 Wave 2）。
- 告警是锦上添花：索引或投递异常只记 warn/debug，不改变工具结果结算。

行为回归位于 `apps/zcode-cli/packages/core/tests/file-touch-conflict.test.ts`。
