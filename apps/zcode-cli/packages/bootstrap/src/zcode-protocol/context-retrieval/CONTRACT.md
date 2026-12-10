# cli-context-retrieval-config

Agent CLI 侧接收 Host 下发的语义向量（Embedding）、Cross-Encoder Rerank 与代理网络配置的协议适配器模块。

不变量：

- API Key 由受信 Host 在连接就绪及设置变更时经 `workspace/updateContextRetrievalConfig` 通道下发至内存，不写入命令行参数或子进程环境变量。
- 通过 `configureContextEngineRetrieval` 同步生效到当前及后续所有 `getContextEngine()` 工作区实例。
