# context-engine-settings

独立管理工作区代码索引（AST 符号图 + FTS5 + Git 共变）、语义向量引擎、Cross-Encoder 精排与提示词增强模型的设置页面模块。

不变量：

- 所有非敏感配置（Base URL、模型名、维度、Top N、开关）仅经 `ISettingService` 写入 `AppSettings`，不维护平行 store。
- 所有 API Key 仅经 `ICredentialService` 读写安全凭据库，绝不写入 settings 或日志。
- 全局只有一个索引管理页（`docs/specs/code-index-v3.md` §2）：不新增分区、侧栏项或第二套状态面。
- 列表状态只经 `ContextIndexAdminPort.listIndexStatuses`（默认零副作用）读取；旧 Host 缺少批读时提示「不支持」，
  不回退到可能触发建库的旧版 `getStatus`。新版单读和批读都不创建引擎。`refresh` 只作为已启用工作区的管理动作，不能代替批读或启用入口；`onDidChangeStatus` 只接收已有路由的推送。
- 汇总只按 Host 的代码构建状态计数，不把待受理命令、`vectorIndexing` 或 `lineageIndexing` 算成代码建库。
  向量补算单独展示；只有缺少 `vectorIndexing` 的旧 Host 才用 `idle` 加 `indexing` 兼容判断。
- `useIndexOverview` 是唯一索引列表 owner，按实际 `contextService` 分组，每组一次只读批查、一个
  `onDidChangeStatus` 订阅，全页一个定时器（代码构建或向量补算时 3s，空闲 20s）。共享模型配置、凭据和最近本地项目仍走 base services。
- 工作区 tab 优先于最近本地项目，按 `workspaceIdentity?.trim() || workspacePath` 去重与激活，不按渲染端系统折叠路径。
  远端保留 host、session 和 target，经 `workspaceServiceResolver` 解析；没有可信 attachment 或处于断连/重连态只显示离线，
  不查本机或同路径另一台设备。行和删除确认展示设备，`data-workspace-key` 区分同路径行。
- Registry 的身份绑定优先于 tab 的旧 session；只有通过身份、Host 和目录核对的 attachment 才能给出请求用的 remoteSessionId。项目 identity 不是 cwd，不能用它的路径替换任务 worktree；增强操作使用调用方的实际 cwd，索引路由按实际请求目录关联快照，不改变 Host 的路径哈希。
- 快照与推送只匹配来源服务内的唯一目标；携带 identity/host/remoteSessionId 时必须相符。真实目录始终独立核对，允许尾分隔符差异，不允许空路径、尾空格或大小写不同的远端目录冒用原路由。服务、会话或目标换代丢弃旧结果，
  较晚返回的批读不覆盖更新的推送/动作。只在单一服务时展示该根目录与占用；跨服务按可见快照合计，不把本机根当成全局根。
- 旧 Host 可缺少方法；RPC 代理会合成函数，调用失败只使用 `@zcode/rpc` 的 `isProxyMethodNotFoundError`
  精确判定本次方法缺失，按服务代际停用对应能力。普通失败不永久降级，不静默重发动作。

- 索引默认关闭：未启用行提供「启用索引」和「删除索引」；唯一启用动作是 `enableIndex`，
  「关闭索引」（`disableIndex`）保留磁盘索引库。不做仓库大小自动探测、不自动启用。
- 未启用行同样显示「删除索引」并复用同一输入确认词对话框：关闭态只停构建与监听、磁盘库还在，
  用户不能被迫「先启用再删除」。关闭态拿不到可靠计数，删除不按 `neverIndexed` 禁用；
  `deleteIndex` 幂等，删除后行仍停在未启用。展示规则由 `indexRowActions.ts` 纯函数统一判定。

```text
tabs + 本机 recent + session registry → useIndexOverview → 按服务批读 / 订阅 → 按 workspaceKey 投影
行操作 / 冻结删除目标 → 校验当前 key + Host + attachment → 目标服务(真实路径) → 只更新原路由
断连 / 换代 → 释放旧订阅、废弃迟到结果 → 重新解析，等待新批读，不重放旧命令
```

路由接口约束：

- `workspaceKey` 的唯一口径是 `workspaceIdentity?.trim() || workspacePath`。`remoteSessionId` 是当前连接代的定位句柄，`sourceServerId` 是 Source Server 的稳定权威；二者都不能替代持久 workspace identity，也不能成为第二套去重键。
- 输入 `workspacePath` 是 attachment 的绑定目录，也是缺省执行目录；显式 `worktreeCwd` 优先作为 `cwd`，索引目标的 `path` 与发给 Host 的实际请求目录均取 `cwd`。identity 中记录的项目根不能覆盖 worktree。快照 `workspacePath` 和可选 `worktreeKey` 都必须与请求目录对应。
- 无法恢复身份的远端 tab 只能用 tab ID 显示离线占位，不向 Registry、历史或 Host 发布占位键，不遮蔽同路径的本机 recent。
- 远端解析必须先按 identity / `remoteSessionId` / `sourceServerId` 确认 attachment，再在该 attachment 内核对实际目录、Host 和目标线路；存在远端元数据时禁止按同路径猜本机或另一台远端。只有无任何远端元数据的本机目标才可走 base service。
- attachment 换代、解绑、断连或 Source Server 不匹配时返回离线/未解析，不复用旧 service；调用方只能使用当前代的 `remoteSessionId`，不能以 tab 上残留 session 覆盖 Registry 的身份绑定。
- `resolveIndexTarget` 和工作区服务 hooks 复用 `workspaceServiceResolver` 的一次准入；历史恢复只比对完整身份和实际目录，不从历史授予连接。Desktop 的混合 accessor 不得把本地索引代理当远端；独立 Web 允许已明确绑定的同一 accessor。冻结动作和回包仍复核原 attachment、代理、Source 和线路。

验收：本机与两台远端同时打开同路径，切换当前项、单端推送/启停/导出、确认中断连再换绑、旧端缺少批读或某个动作，
其余行应保持独立可用；同一 session 替换代理后重新探测，旧代理的结果与删除确认不能作用于新代理。
