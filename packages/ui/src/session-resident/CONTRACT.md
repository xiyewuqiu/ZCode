# Session resident UI

本模块是会话驻留的 UI 产品投影，不拥有 session、lease、projection 或命令队列事实。产品规则见 [驻留与挂接](../../../../docs/specs/session-resident-attach.md) §13.5–§13.6。

## 状态所有者

```text
Main SessionResidentHub → writeOwner / readonly lease / takeover 结果
Host bridge             → 当前 attachment 的请求关联和 lease 绑定
ConversationProjectionStore → 当前连接代的历史、帧、lifecycle 与 backgroundWorks
本模块                  → access view 的文案、按钮和写入门禁投影
```

`resolveSessionResidentAccessView` 只接受 Host service 已确认的 `owner | readonly | unavailable` 角色以及当前 projection。它不申请 lease、不缓存角色、不因为窗口聚焦、连接 ready、旧快照或父轮结束推断写权。`canWrite` 必须在调用写操作时由调用方再次检查同代 service 门禁；本模块的布尔值不能替代 service 的最终准入。

## 产品入口

`SessionResidentAccessNotice` 是会话内容区的状态提示组件：

- 只读窗口只展示历史、实时更新和活动详情；没有有效本机只读 lease 时不显示接管按钮。
- 本机桌面、可写工作区、非远程 workspace、非侧聊且 projection 仍是当前 live 代时才显示接管按钮。
- 接管期间禁用重复点击；明确忙拒绝保持只读和原流，结果不明只提供重连，不自动重试。
- `unavailable` / `disconnected` 只提供显式重连；重连回调必须调用既有 `connect({ forceSnapshot: true, resetLifecycle: true })`，不能重发旧初始化或用户命令。
- 后台提示只在当前 live projection 的 `backgroundWorks` 中存在 `status === "running"` 时显示。断线保留历史，但不把旧 running 事实当作新鲜执行状态。

## 远端边界

远程连接向导的 `isRemoteSessionResidentTakeoverTarget` 是远端判定的单一纯函数；本模块复用它，避免独立 Web、手机、SSH/WSL/Docker 远端或带远端 identity 的会话出现本机接管入口。远端连接向导只维护连接 flow 和后台连接进度，不保存 session resident 角色或 lease。
