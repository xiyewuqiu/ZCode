# Remote Workspace Session in a Workspace Window（当前事实）

远程 workspace 作为当前 workspace window 内的逻辑 session/tab 打开，不为每个 workspace 另建 BrowserWindow；
本地与远端 scope 统一由该窗口唯一 Window Host 承载。SSH 按 `remoteHostKey` 共享 Host 内连接，WSL 按
`normalized(distro,user)` 共享 Host 内连接；Docker/Server 使用 dedicated connection，但不创建额外 Host PID。

```text
Workspace Window
  └─ Window Host（唯一 PID）
      ├─ LocalSource -> local workspaceKey -> local zcode-cli
      └─ RemoteConnectionRegistry
          ├─ shared SSH connection (remoteHostKey)
          │  ├─ remoteSessionId A -> ssh workspaceKey A
          │  └─ remoteSessionId B -> ssh workspaceKey B
          ├─ shared WSL connection (normalized distro/user)
          │  ├─ remoteSessionId C -> wsl workspaceKey C
          │  └─ remoteSessionId D -> wsl workspaceKey D
          ├─ dedicated Docker connection -> docker workspaceKey
          └─ dedicated Server connection -> server workspaceKey
```

## 身份与路由

- `workspaceIdentity` 表示隔离身份，`workspacePath` 表示目标环境中的真实路径。
- session、tab、CLI、缓存、队列、历史和远控 key 使用
  `workspaceKey = workspaceIdentity?.trim() || workspacePath`。
- 文件操作与命令 cwd 使用 `workspacePath`。
- 远程 workspace 必须传递统一构造的 `workspaceIdentity`；远控还必须传递 `remoteSessionId`。
- renderer 通过 workspace service resolver 选择 workspace scope，不能只按路径匹配。

## 生命周期

```text
select/connect remote workspace
  -> establish remote workspace scope
  -> register workspaceIdentity + remoteSessionId
  -> Main forwards request to the window Host
  -> Window Host allocates remoteSessionId and resolves/creates connection
  -> Window Host creates identity-validated scoped attachment
  -> pane subscribes session projection
  -> mobile may attach to the same Host/CLI
```

关闭 pane 或切 workspace 不应误杀其他 workspace 的 CLI；关闭单个 attachment 不销毁 Window Host 或仍被使用的连接。
WSL logical session 关闭时按 workspace generation 释放对应 runtime，最后 owner 消失后保留 60 秒 idle TTL；
Docker/Server dedicated connection 按 logical session 生命周期回收。Main/relay 只做连接请求、端口与 attachment
调度，不复制远端 session 状态。

## 窗口内视图与重连交接（R22）

```text
窗口 TabStore 关闭指定 tab → 同一快照发布 user-close
  → 核对剩余 tab、分屏布局和工作台组的 workspace / attachment 引用
  → 只在最后引用显式关闭时取消本次请求、移除本窗口历史、释放对应 logical session
Host bind / replacement ACK → Renderer 注册表核对原路由与新 attachment → 更新视图投影
```

- TabStore 只拥有窗口导航。pane 和工作台组持有各自的视图绑定；项目身份隔离，实际目录单独核对，不能拿 worktree cwd 当项目身份。关闭、刷新、重排、恢复和 rekey 都不是停止会话或重发输入的指令。其他窗口、手机和后台执行的生命周期仍由原 Host / Source 裁决。
- 连接选择复用注册表解析；焦点切换不授予身份绑定。可恢复断线保留原 id 等待交接，终态或已重开的无 id 标签不能接收旧换代。异步返回只提交仍有效的请求；取消和释放不得注销已被其他视图接管的 attachment。
- 启动补齐只填缺失的标签，已存在视图的 id、焦点和较新的绑定优先于持久化快照。当前活动工作区仍按原设置合同恢复，不从历史重建执行状态。

### 交错验收（待运行）

1. 同一远端开两个视图（含同一项目的不同执行目录、跨标签分屏和工作台组），关闭其中一个；保留另一视图的展开、服务、历史及订阅，不发停止或重投。设置页覆盖时关掉无关标签，最近工作区不变。另一个窗口同会话继续可用。
2. 本地与两台远端路径相同，切换、关闭、重开其中一台；取消回执晚于重开时不删除新历史，不误取消另一台，不从同路径借连接。取消向导遇到已被工作区使用的共享 session 不释放它。移除、换代或启动期延迟清理历史凭据时，仍被保留条目引用的 key 不删除。
3. 旧连接 A 断线，B 注册后才处理 A 的激活、关闭或换代；只接收与原 id、身份、目录及已注册新 attachment 相符的交接。重连途中移除再重开，旧请求的成功和失败均不得重新认领或覆盖新视图。
4. 首帧与补齐之间手动重连、打开 worktree 或重新识别 Source；旧快照不得覆盖现用线路或重建旧身份。当前 attachment 可复用时不再连接，恢复中的同一工作区不因重复入口再次发起请求。

## 回归边界

- 同路径但不同 remote identity 必须隔离。
- desktop continuous 与 mobile replayable 必须连接同一 workspace CLI。
- 切换 workspace 后，文件/terminal cwd 使用新 `workspacePath`，缓存与 session 按 workspaceKey 隔离。
- 手机端不得另起独立 Host 或 Agent runtime；它只能 attach 桌面窗口唯一 Window Host 的既有 scope。
- Window Host registry 不跨 BrowserWindow 共享，避免身份、端口和故障域越过窗口边界。
