# context-engine-settings

独立管理工作区代码索引（AST 符号图 + FTS5 + Git 共变）、语义向量引擎、Cross-Encoder 精排与提示词增强模型的设置页面模块。

不变量：

- 所有非敏感配置（Base URL、模型名、维度、Top N、开关）仅经 `ISettingService` 写入 `AppSettings`，不维护平行 store。
- 所有 API Key 仅经 `ICredentialService` 读写安全凭据库，绝不写入 settings 或日志。
- `ContextIndexStatusCard` 通过 `IContextService.getStatus/refresh/onDidChangeStatus` 呈现工作区唯一真实索引状态。
