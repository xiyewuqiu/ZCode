# Server 兼容入口

- `@zcode/server` 公开 `createHttpServer`；`@zcode/server/stdio` 公开 `wrapStdio` 与 `createStdioServer`。进程启动文件不作为库入口。独立 Server Core 不反向引用这里的装配实现。
- HTTP 实例持有自己的短期 Host capability 存储；默认有效期 30 秒。签发和消费使用同一存储，消费先删除再判有效期，恰好到期或重放均失败。票据不进入日志。
- stdio 的 stdout 只承载协议帧，诊断走 stderr。反向客户端与 Agent 连接作用域使用同一连接；可信中继使用 `desktop-continuous`，不复制任务状态或输入队列。

```text
stdin end / error 或终止信号 → registerStdioProcessLifecycle 合并退出请求
  → stopRpc：同步撤下通道 → 等连接作用域注销 → 释放 socket
  → dispose：释放服务 → 按累计退出码退出
```

`entry-stdio.ts` 与 `entry-external-stdio.ts` 复用进程生命周期，不混用各自的业务协议。RPC 停止和服务释放分别限时；前者超时仍尝试后者，超时不代表已排空。验收：长时间无输入不退出；EOF 后再来信号不重复清理、退出码可升级；任一阶段失败或超时按失败退出。

## [C9 场景 2、4、6](../../../docs/specs/source-authority-reconnect.md#7-验收场景)：Source 传输交接

```text
Adapter 按 target 占用 opening → 撤旧代 → 开流 → 复核原 ingress 与 binding → 交付 channel
Manager 使用该 ingress 握手 → 绑定认证后的 serverId → 发布 online → 按原代借用文件能力
```

- 复用探测端口握手失败时，回退 `ensureDaemon` 返回的新 ingress 同时用于握手与绑定。撤旧代时即使同步重入开流，最晚取得 opening 的调用胜出。交付前复核失败仅销毁本次未移交的 channel 并保留原错误；已移交通道仍跟随物理 lease。
- 文件能力只借已认证的当前 ingress。Manager 透传单次 `exec` 的取消信号；Adapter 叠加原 ingress、在线 owner 与调用方的信号，等待前后均复核。SSH、WSL、Docker 在解析、开流或首块进度中撤销时，旧等待者只失败一次，不再写后续字节或发布进度、成功；单次取消不撤销同代其它调用，换代不借后继线路。
