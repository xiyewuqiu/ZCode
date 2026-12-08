# 个人构建行为约定

本仓库用于个人自用构建，以下行为与上游默认值不同：

## 更新

- 更新检测与下载固定使用 `github.com/xiyewuqiu/ZCode` 的 GitHub Releases。
- electron-updater 使用 generic provider，读取最新 Release 中的 `latest.yml` / `latest-mac.yml` / `latest-linux.yml`。
- 打包版忽略 `ZCODE_UPDATE_FEED_URL` 与 `--zcode-update-feed-url`；开发态仍保留本地 feed 调试入口。
- 启动时不再请求上游 `client/configs` 强制升级接口。
- 手动升级、架构不匹配下载和更新日志链接统一指向最新 Release 页面。

## 登录

- 首次启动不因缺少账号或可用 provider 自动打开登录页，直接进入工作区。
- 上次 JWT 失效留下的重启标记只清理，不再自动弹出登录页。
- 手动登录、provider 连接等显式入口保留。

## 模型设置

- 模型设置页不展示 Start Plan / Coding Plan 等账号套餐供应商，只保留用户自行添加的 API Key 供应商。
- 账号套餐的详情、购买和状态卡片因没有导航入口而不再可达。

## 网络与遥测

- `@zcode/telemetry` 为纯 no-op：不采集、不排队、不上报。
- 官方 OAuth、账号资料、Coding Plan、云端分享、反馈、营销、云内容、语音、客户端灰度配置等上游业务请求全部禁用；本地 SQLite、设置、provider、插件、MCP 与模型 API 保留。
- 远程控制 relay 保留；它只做鉴权、配对、心跳与转发。

## 上下文引擎与提示词增强

- Context Engine 见 [context-engine.md](context-engine.md)，Prompt Enhancer 见 [prompt-enhancer.md](prompt-enhancer.md)。
- 索引与增强均不引入 Python、Docker、外部向量库或原生 C++ 依赖。
