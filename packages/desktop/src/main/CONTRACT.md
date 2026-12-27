# Desktop Main：驻留归属存储与任务实时路由

Main 负责进程接线、归属裁决和消息转发，不持有任务、会话内容、执行队列或渲染投影。会话事实由 CLI/session-store 持久化，已接纳输入由 CLI/runtime 的 `CommandInbox` 串行处理。下述登记、关联和镜像都不能作为执行结果。

## 入口与状态所有者

| 入口 / 实现 | 责任 |
| --- | --- |
| `sessionResidentRegistryStore.ts` | `createSessionResidentRegistryStore`、条目 schema、类型和文件常量；只读写恢复提示，不授予写权。 |
| `taskRealtimeBus.ts` → `taskRealtimeBus/` | `taskRealtimeBus.ts` 是唯一公开入口；目录仅拆分总线实现。Main 装配创建同一个 `TaskRealtimeBus` 实例，导入模块不会启动总线。 |
| `desktopRemoteSessions.ts` | Window Host 远端 attachment 的 Main 侧 IPC 适配器；只保留脱敏 descriptor、请求关联、端口换代和释放 flight，不持有任务、会话投影或执行队列。 |
| `desktopHostProcess.ts` | Host/执行根的 Main 侧进程生命周期适配器；只负责 fork、进程级事实、窗口绑定、消息转发和退出收口，不保存会话业务状态。 |
| `taskRealtimeBus/bus.ts` | 登记物理 Host，校验共享信封，签发与摘除 run lease，管理本轮镜像聚合、普通事件去重、命令和邮箱投递关联。 |
| `taskRealtimeBus/broadcast.ts` | 在同一组 Host、批次上按工作区投递、重放或报告缺口。只读访问登记表结构，不更换 Host、不签发租约。 |
| `taskRealtimeBus/stream-batch.ts` | 在传入批次上合并、切片、分配序号、计量和保留可重放前缀；不另建缓存、不接触进程。 |
| `taskRealtimeBus/types.ts` | 物理 Host、执行租约和待发批次的内部类型；不提供独立写入口。 |

`SessionResidentHub` 是本机会话写归属与只读 lease 的唯一裁决者。Bus 的 run lease 只标识本轮任务执行路由。两者通过装配注入的查询互查，不复制对方的登记表。`workspaceIdentity?.trim() || workspacePath` 是身份键；复核正在使用的物理目标还要核对路径与 identity。本地归属检查不套用到远端 authority。

## 无窗执行与窗口路由

沿用[本地执行组合根 §2–3](../../../../docs/specs/local-runtime-composition.md)和[本地中央执行服务](../../../../docs/specs/local-central-service.md)的进程与连接边界。Main 在 fork 时指定 `execution-root` 或 `execution-surface`，不接受 renderer 或 `InitLocal` 指定角色。

```text
localExecutionProcess.ts → ensureLocalExecutionProcess → Hub 按环境发现 / 登记原根 child（含启动中）
窗口登记 → connectLocalExecutionProcess → Hub.bindLocalExecution 核对双方原 child 与环境
         → 每窗独立 MessageChannelMain，同一 routeId
           ├─ execution/serve   → 无窗根 → 对应 route 的驻留桥 → Hub 裁决窗口归属
           └─ execution/connect → Window Host → 仅经私有连接接入根
关窗 → 摘窗口、撤该窗口观察范围 → 等原路由和在途工作排空 → 仅回收已证明空闲的窗口 Host
```

- 验收：同环境两窗复用启动中的根，端口交付不代表 RPC、内部连接就绪或已获写权。窗口登记、绑定或配对失败只撤销本窗接入与对应 route；单窗失败不能作为杀根依据。根自身启动、登记、接线或 `InitLocal` 失败时，才沿原 `dispose` 屏障回收本次新建根，不误杀复用中的根。退出中的根仍占用环境，真实 exit 后才允许替换。

- 无窗根不是摘窗后的 Window Host。不得将根加入窗口表、重挂候选、后台目标或窗口空闲回收；最后一窗关闭不是根退出。重挂不迁移执行者，不给根投递 renderer 端口或窗口能力。
- 根的发现、进程创建、私有连接、窗口绑定和退出由原装配及 Hub 负责，不在 Bus 或磁盘注册表维护另一份进程目录。`routeId` 只用于原物理连接寻址，不是授权。断链不降级为窗口本地执行，也不重发已提交命令。
- `hasPendingWork(hostId, child)` 只报告匹配物理进程的回投栈、执行租约和两端在途关联。空结果不能替代 Host/CLI 的空闲证明；投递前 `beforeHostWork` 复核原 child 并协调撤销探测。

## 驻留归属存储

```text
Hub 筛选可恢复根记录 → save 校验、规范化、排序 → 临时文件写入 → rename 同步提交
重启 → load 严格校验、按 sessionId 取首条 → Hub 标为 recoverable → 显式认领后才有 live owner
```

- 仅保存 `sessionId`、`workspacePath`、可选 `workspaceIdentity`、`ownerHostId`、`ownerWindowId`、`writeLeaseId`、`acquiredAt`。临时 child 绑定、未送达占位、只读订阅和运行状态不入盘。旧 Host ID 或写代不证明进程仍可用。
- 文件版本为 1，最多 10,000 条；校验和覆盖版本与排序后的条目，不含 `updatedAt`。缺文件返回空；格式、版本、校验或读取失败记录警告并返回空。非法快照不覆盖原文件；写失败清理临时文件、告警并返回 `false`，不改内存归属。`clear()` 走同一空快照提交流程。
- 关停冻结、清除数据和提交重入由 Hub 处理；存储不自行决定何时恢复、冻结或重试。

## 实时投递顺序

```text
registerHost(hostId, child, windowId) → 为每个可见 workspaceKey 建立投递代
申请 run → 复核物理 Host 与归属 → 按 [workspaceKey, taskId] 占位 → 回投成功标为 delivered
流式 op → 复核原 Host、目标、runId / traceId → 合并、编号 → 按原收件代投递
终态或显式释放 → 按对象先摘本代 lease、批次和 timer → flush 摘下的末批
Host 退出 → 先摘旧路由和租约、固定原收件代 → 末批 → owner_lost → 结算原在途关联
```

- 重复登记不模拟退出。换窗或退出再进入工作区产生新投递代，其他工作区保持原代。同步回投前后都按对象复核，不能凭同名 Host 或任务键清掉后继。Hub 可见签发中的占位，但命令路由仅使用已送达的租约；签发失败只撤销本次新增且仍未交付的对象。
- 普通事件按 `eventId` 有界去重，不能伪造镜像批次、gap 或 owner_lost。匹配本轮的消息落盘、状态变更通知先冲刷已有镜像；此时不据通知释放 lease。同步广播重入先完成本批所有收件人，不形成业务队列。
- 镜像按 1,000 ms 聚合；审批、询问和终态立即处理。文本每片最多 64 Ki 个 UTF-16 码元且不劈开代理对，单批按 UTF-8 信封计量，上限 512 KiB。超限批仅原 owner 可收完整分片，观察端收带水位的 gap；不可拆分或编码失败不发半批。
- 每轮最多保留 60 批、合计 512 KiB 的连续前缀。重入工作区时仅当 `seq=1` 至当前水位完整才重放，重置投递 `eventId` 而不改业务序号。丢失前缀不以残尾重放；丢帧按原收件代补送 gap，不阻断其他端。

## 点对点请求与验收

- owner command 与 session message 分别按原请求者和原请求号去重；先登记独立物理投递号，再复核源、目标及归属，回执只回原请求者。命令核对 run 与工作区，带命令结果时还核对业务命令号。终态之后的 stop 回执仍可结算原关联。
- 邮箱保留业务 `messageId`。只有 `sessionId` 时不猜执行环境；多环境同号、未成功签发、recoverable 或归属冲突均不改投。`SessionRouteAnnounce` 仅在没有已知执行者时提供地址，不授予写权。
- 两类物理投递各有 30 秒超时。超时、投递异常或目标退出不证明业务未执行，不重发；同步 ACK 已结算时不再补失败。源端退出不向同名后继补回执。
- 回归场景见 `../../test/sessionResidentAttach.test.ts`、`../../test/sessionResidentPersistence.test.ts`、`../../test/sessionResidentTakeover.test.ts`：签发失败与终态重入、超限镜像与重进工作区、重复请求与同名 Host 替换、损坏恢复和整树交接。无窗根与窗口重挂按组合根规格 §4.1 验收。
