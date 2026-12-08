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
