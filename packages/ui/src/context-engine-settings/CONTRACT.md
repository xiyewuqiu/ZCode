# context-engine-settings

独立管理工作区代码索引（AST 符号图 + FTS5 + Git 共变）、语义向量引擎、Cross-Encoder 精排与提示词增强模型的设置页面模块。

不变量：

- 所有非敏感配置（Base URL、模型名、维度、Top N、开关）仅经 `ISettingService` 写入 `AppSettings`，不维护平行 store。
- 所有 API Key 仅经 `ICredentialService` 读写安全凭据库，绝不写入 settings 或日志。
- 全局只有一个索引管理页（`docs/specs/code-index-v3.md` §2）：不新增分区、侧栏项或第二套状态面。
- 列表状态只经 `IContextService.listIndexStatuses`（默认零副作用）读取；**禁止**用 `getStatus`
  填充列表或状态胶囊，否则打开设置页就会触发建库。Host 未实现该接口时只提示「不支持」，不回退。
- 轮询由 `useIndexOverview` 独占：一次 `onDidChangeStatus` 订阅 + 一个定时器（构建中 3s，空闲 20s）。
- 索引默认关闭：未启用行只显示「未启用」+「启用索引」；唯一建库动作是 `enableIndex`，
  「关闭索引」（`disableIndex`）保留磁盘索引库。不做仓库大小自动探测、不自动启用。
- 未启用行同样显示「删除索引」并复用同一输入确认词对话框：关闭态只停构建与监听、磁盘库还在，
  用户不能被迫「先启用再删除」。关闭态拿不到可靠计数，删除不按 `neverIndexed` 禁用；
  `deleteIndex` 幂等，删除后行仍停在未启用。展示规则由 `indexRowActions.ts` 纯函数统一判定。
