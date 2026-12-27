# Server Core 与 Supervisor 的私有通信

## 公开入口

`index.ts` 是本模块唯一公开入口：`contract.ts` 提供 `CoreSupervisionPort`，运行时适配器只通过它绑定信号、Supervisor IPC 和 heartbeat；`module.ts` 仅声明模块元数据。`core.ts` 负责把该适配器接入当前 Core，不允许 Supervisor 反向导入 Core 进程实现。


- Core 在异步启动前绑定，清理完成后解绑。适配器不拥有停止状态、空闲预约、服务、计数或计时器的生命周期。
- 更新握手按消息读取 Core 当前的门，交由原门校验 generation、requestId 与活动版本。只有该门可请求条件停机。普通停止不等待门可用。
- Core 先上报活动，再等待 `ready` 发送成功，复核停止状态后才开启心跳。每次心跳从同一任务清单读取数量，Core 清理时取消。
- IPC 断连或发送失败以 rejection 交回调用方；失败不是 ACK。排空失败仍走 fatal，不发送成功确认。参见 [R2 生命周期规格](../../../../../docs/architecture/r2-server-cli-and-daemon.md)。
