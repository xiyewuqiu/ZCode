# Server Core

## 公开入口与依赖方向

- `index.ts` 是 Supervisor 消费的 Server Core 协议入口，只暴露条件停机的 schema、`CoreUpdateGate` 和 CLI 代理 stdio 的稳定入口；它不启动 Core，也不拥有 Supervisor 状态。
- `core/index.ts` 是 Core 进程内部的 Supervisor IPC 适配器入口，提供 bind/send/heartbeat 及其契约；`core.ts` 只作为进程启动根，不被 Supervisor 反向导入。
- `http.ts`、`hostCapability.ts`、`ingressToken.ts` 等实现由 `core.ts` 装配，调用方不得越过本目录入口复制监听、票据或关闭状态。

`entry.ts` 是进程启动入口，只负责读取 generation、调用 `core.ts` 的 `runServerCore` 和报告启动失败。`http.ts` 提供 `createCoreHttpServer`，不加载启动入口。Core 经 `core/index.ts` 接入 Supervisor 私有 IPC，不从旧 `@zcode/server` 装配业务服务。

```text
Supervisor fork → 绑定本代 IPC → Host 服务装配 → 回环监听成功 → ready → 心跳
停止 → 同步封住准入 → 停活动跟踪 → HTTP 与两类 WS 关闭 → 等调用及连接注销排空
     → 释放 Host 服务 → shutdown-ack → exit；清理失败报告 fatal 而非成功确认
```

- 进程内同代、同 Server 与数据根复用一次启动。关闭后拒绝复用。启动失败摘要最多 500 字符，IPC 不可用时仍退出。
- `/ws` 用 `web-remote-replayable`，不能使用受信 Desktop 专属的 Provisioning 或受管 worktree。`/ws/host` 另消费一次性票据，使用 `desktop-continuous`，仅此路径可挂反向资源通道。身份映射在出入方向成对执行；连接作用域复用原始 Agent 的写归属，不让 relay 成为新 owner。
- 两条路径共用同一个更新门。每个 socket 只注销一次；网络关闭宽限不代替业务排空。验收：升级期间关闭不接新 RPC；最后一个异步注销未完成或失败时不得发成功 ACK；重复关闭复用关闭结果。条件停机另需本代本次请求确认，见 [R2 生命周期](../../../../docs/architecture/r2-server-cli-and-daemon.md)。
