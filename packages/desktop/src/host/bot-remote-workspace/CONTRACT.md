# Bot remote workspace resolution

Host 根据 Source Directory 与当前窗口的连接 Registry 解析 Bot 工作区，不保存第二份连接或会话状态。

仅使用当前 server ID + workspacePath 身份。优先复用同一工作区的在线连接；重连按已有 Source/Profile 选择线路，不查旧数据库或旧 identity alias，不执行历史数据合并。
工作区身份、执行目录、owner/lease 和 stale run 保护沿用已有端口。
