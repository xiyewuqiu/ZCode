# cli-context-retrieval-config

受信 Host 在连接就绪或设置变更时发送 `workspace/updateContextRetrievalConfig`。入口 `updateContextRetrievalConfig` 用共享 schema 校验整份配置，在 CLI 内存中创建向量和精排提供方；不把凭据写入启动参数或子进程环境变量。

```text
Host 配置 → 协议校验 → 构造提供方 → configureContextEngineRetrieval → 当前进程已有及后续的 ContextEngine
```

- 更新不是按工作区合并的补丁。缺少 `embedding` 或 `rerank` 时相应提供方传 `null`，上下文摘要开关仅在 `contextualSummaries` 明确为 `false` 时关闭。
- 有代理、绕过规则或 CA 路径时，两类提供方共用按该网络配置创建的请求实现。
- 应答回显 `workspace`；`vectorEnabled`、`rerankEnabled` 反映是否构造出相应提供方，不是网络连通性或鉴权测试结果。
