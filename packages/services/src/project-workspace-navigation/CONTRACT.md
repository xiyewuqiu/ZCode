# 项目 workspace 导航 admission

唯一目录 owner 是 ProjectService，唯一远端连接与 logical scope owner 是窗口 Registry / SourceManager。导航只组合现有端口，不缓存项目/任务事实，不拥有 Agent 或 accepted queue。

本合同有两种交付模式，但共用同一套项目归属和目录 admission：

- `web-remote-replayable`：手机/共享 Host 路径。共享 Host 可复用已在线物理 Source，返回 replayable 的脱敏 remote descriptor；不创建桌面 continuous attachment。
- `desktop-continuous`：Desktop trusted 路径。只允许 Main 从可信 IPC sender 解析窗口后选择，renderer 不能提交或覆盖 `clientMode`；返回结果继续由该窗口的 Host/Registry 作为 continuous workspace 入口使用。

`packages/desktop/src/main/desktopProjectWorkspaceNavigationIpc.ts` 是本模块的 Main 适配器。`desktopRemoteSessions.ts` 在 Main 注册它，服务入口不重导 Electron 实现。适配器只验证发送窗口、主帧和请求形状，再调用注入的 `prepareProjectWorkspace`，不读目录、不持有连接或租约。

两种模式都只接受项目意图：`projectId`、`hostId`、`draftId`、`reuseDraft` 或 `task: { taskId, workspaceKey }`。不接受客户端指定 `cwd`、`workspacePath`、`workspaceIdentity`、`remoteSessionId`、连接 target、windowId 或其它 route hint。

本地 prepare 直接返回既有目录解析结果；远端只接受本机保留的 host、仍可用的入口以及在线物理 owner。prepare 前后检查 membershipId、入口 ID 与 owner；Registry 在提交 provisional scope 前再次执行同一检查，失败只回收该次 provisional scope，不关闭被其他窗口/手机/桌面共享的 owner。

成功返回 Host 目录结果与 Registry 生成的脱敏 descriptor。Main 只转交 descriptor，不解释项目业务。共享 Host 的 `web-remote-replayable` admission 不代替 Desktop `desktop-continuous` 的侧栏选择和 tab 绑定；Desktop 入口只能复用同一 `prepareProjectWorkspace` pending/request-correlation 链路，并在 Main 可信边界选择 continuous 模式。

导航请求重试去重与替换归通信请求生命周期；不得在本模块创建第二份业务状态。离线、入口移除或物理换代均失败，绝不隐式 reconnect 或从旧 settings 复活连接。

既有任务按 Host 权威树核对归属（含合法 null）、工作区键和原始目录；分别比对绑定目录与 `cwd ?? workspacePath`，不按当前 roots 重定向历史任务，不调用 prepareSession。新建才复核所选项目的当前主目录和附加目录；本地空项目允许首次准备时初始化。

```text
renderer 仅提交项目意图
  → preload 严格转发，不带 clientMode/路由键
  → Main 从 event.sender 解析 BrowserWindow
  → Main trusted entry 选择 desktop-continuous（手机调用保留 web-remote-replayable）
  → 窗口 Host 读取 ProjectService / RemoteProjectService
  → owner、成员、入口、目录和 generation 复核
  → Registry 暂存并提交 scope
  → Main 返回脱敏 HostPreparedProjectWorkspace
```

静态回归场景（运行时待验）：

- 本机及两个 Source 同路径、同任务 ID，按 Host 和原 workspaceKey 分离。工作树 `/trees/t` 与绑定目录 `/repo` 分别保留；任一目录或身份串到别的任务时拒绝。
- 任务已从 P 移到 Q、原 root 被替换或项目已软删，按当前归属和原 cwd 恢复；合法未归类仍为空。查树后或临时绑定期间改归属（含 null 与项目互转）拒绝旧请求，重新点击才读新归属。新建准备期间换主目录或改附加目录不交付旧结果。
- 两窗口共用 Source，等候目录时断连换代、同编号入口改挂别的项目、成员移除重加、在线状态撤销或 Registry 返回不符的绑定，均不得交付旧导航；预提交失败只由 Registry 回收本次临时 scope。
- 旧 preload 没有 `prepareProjectWorkspace` 时，renderer 的可选 `IPlatformService.prepareProjectWorkspace` 保持 `undefined`，这才表示能力缺失。
- bridge 已提供但当前 host/member/generation/project 无效时，真实 admission 错误必须 reject；不得 fallback、吞错或再次宣称 unsupported。
- renderer 伪造 `clientMode`、`windowId`、`workspacePath`、`workspaceIdentity`、`cwd` 或 `remoteSessionId` 的严格 IPC payload 必须被拒绝；可信 Main 选择的 mode 才能到达 Host。

路由约束：`workspaceIdentity?.trim() || workspacePath` 是工作区键；只在目录比对时忽略末尾分隔符，不能改写文件路径、根目录或目录名尾空格。`ProjectService 解析 → 校验 Host、目录和身份 → Registry 校验 owner 并绑定 → 返回带 remoteSessionId 的 descriptor`。远端缺失身份只允许从已选 Host 构造；显式身份必须属于所选 Host。任务目录由 ProjectService 与原任务记录核对，worktree 的 cwd 不要求等于项目身份中的根目录。验收：同路径不同 Host 不复用，`/repo/` 与 `/repo` 可匹配同一远端目录，切换连接后旧路由不能接管新请求。

本地未归类草稿导航还接受可选 draftId（UUID）与 reuseDraft；由 ProjectService 校验和准备。与 projectId/task 互斥，不接受客户端自行指定目录；目录的待发送身份与首发消费仍归客户端现有命令恢复链路。
