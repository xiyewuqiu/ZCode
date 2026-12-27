# Conversation workspace 目标解析

模块组合 Root 提供的操作端口，解析“在项目外工作”的目录和身份。窗口 tab store 是 tab 的唯一 owner，Registry / SourceManager 是远程连接和 Source 归属的唯一 owner；解析器只读取事实，不保存副本。

远端不能解除项目绑定，直接拒绝无项目目标。路径相同不能代表设备相同；Source 解析只消费持久化 alias，含糊结果不猜。workbenchTarget 仅解析分屏焦点，最终创建仍交给 ProjectService 按显式项目准入。本地继续使用既有目录解析端口。调用方只使用公开入口和契约。

修复原因：原解析文件落在未受管的 ui 模块，阻塞 pre-push。现在用独立 app 层承载端口编排，契约采用最小只读 tab 视图，避免反向依赖 Root / Zustand。

此模块不改变桌面 continuous、手机 replayable/shared-host、连接重用或持久化边界；具体打开行为与重试语义继续由注入端口负责。

路由验收：焦点 pane 的路径、非空 identity 和 remoteSessionId 一起传递。只有路径的本地 pane 使用窗口 base services，不能借用同路径的活动远端。远端由 Registry 的当前身份绑定选 attachment；重连回填前不得命中其它 Host 或回落本地。`pane → 当前绑定 → endpoint + workspaceKey 租约`，旧租约的清理保留原 endpoint，不影响新绑定。V4 facade 用 `workspaceKey + 实际目录 + remoteSessionId` 区分订阅、待确认帧及流控路由；同一工作区的不同 cwd 不互相复用或退订，runtime 失效仍按 workspaceKey 清理整代。

服务路由（`docs/specs/desktop-agent-evolution.md` §4.1）：

```text
显式 scope → 窗口 Registry 的 identity 绑定（优先于旧 session）或指定 session
           → workspaceServiceResolver 校验 attachment、Source、目录和断连态 → 当前服务
           → 调用方以原 workspaceKey 关联请求，以 worktreeCwd 或 workspacePath 做 IO
```

- `workspaceKey = workspaceIdentity?.trim() || workspacePath`；`remoteSessionId` 只选连接代，`sourceServerId` 必须与已登记的 Source 相符。Host 发布的 identity 与实际目录是两个字段，不能从项目 identity 还原并覆盖 worktree。旧端缺少字段时不得放宽到仅凭路径认领。
- 只有路径的本机 scope 即便与活动远端同路径也只用窗口 base。仅有远端标记但未连接、绑定冲突或有断连覆盖层时保持 waiting，不扫描相同路径的连接，不启动本机服务。换代后原代理不再授权；历史快照不含连接句柄，按完整身份和实际目录匹配，不能从另一 Source 继承快照。
- 验收：本机、SSH 和 Docker 同路径且交替激活，旧 tab 在身份重新绑定前后、同 Source 更换线路、另一 Source 冒用原身份、项目根与任务 worktree 不同，分别核对服务、cwd、连接代和历史条目。均不改变 owner/lease、消息重放和任务准入。

- 旧 attachment 仅带 session 和 Source 时，按该 session 唯一登记的项目身份核对 Source，不以任务 cwd 另造项目。`worktreeCwd`、任务 `cwd`、`workspacePath` 按首个非空目录决定 IO，保留原串；有远端声明的解除绑定请求即使 tab 已关闭也不能转成本机请求。
- 插件创建：焦点 scope → 当前 attachment → 在实际目录读取技能 → 复核焦点、目录、身份、连接代与代理 → 交给 Root 原创建入口。读取或准备中切换同项目 worktree、断连、同 ID 换代理时丢弃旧预填，不重放。

### 工作树与重连验收（Desktop / Web，待运行）

```text
焦点 pane 或指定 tab → 窗口 Registry 核对项目身份、Source 与当前 attachment
                    → 同一快照取服务，实际 cwd 发起操作
解绑 / 断连 / 换代 → 停止准入；提交、快照回填前复核原 attachment 和代理，失效即丢弃
```

- 本机与设备 A、B 同开 `/repo`，交替激活。只传路径仍用本机；显式身份只走当前绑定，旧 session 不抢新绑定。仅历史标记、冲突 Source、同名但端点不同的直连 Server 均不得借用连接。直连名称和 URL 不提供 Source 身份。
- A 的项目根为 `/repo`，实际 cwd 为 `/trees/t`，B 或 A 的另一项目也可打开 `/trees/t`。分别用项目身份、已绑定 session 请求；旧 attachment 缺 identity 时只认该 session 唯一在册的身份，歧义拒绝。不得由执行目录反查项目，也不在准入后再要求目录等于项目根。分屏预填与索引仅向 A 的实际 cwd 发请求，回包仍核对 cwd。
- 主 pane 携带项目身份和实际工作树目录，当前 tab 登记同一身份的项目根：发起创建时保留 tab 的绑定目录，文件操作只用 pane 的实际目录。不同身份不得互补字段。
- 旧 attachment 无身份且被 A、B 两个身份同时引用时，即使指定其中一个身份也不得拿到共用服务。索引列表里不同远端若错误共用同一条只接受路径的索引代理和同一目录，保留两行但不准入读写；不影响其它独立代理。
- 技能读取或索引确认中断连、解绑、同 ID 重注册（即使复用 accessor）或更换实际代理。等待时不发 RPC，旧结果、旧确认不能作用于新代；B 和本机不受影响。仅重新发起的操作使用新代。
- 原生窗口内本机项目共用本窗口登记的 base，不改变执行者或创建新连接。窗口连接撤销后即使旧 Provider 仍在，归档清理、插件预填提交和索引动作也不能拿它代替已撤销的 base；更换 accessor 后即使底层代理相同，原确认仍失效。独立注入的非窗口读取不改变。

插件创建菜单和控制器复用 workbenchTarget 解析焦点项目；设置菜单只发起同一创建命令，预填在目标会话成功创建后消费，不持有第二份项目状态。
