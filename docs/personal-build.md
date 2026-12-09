# 个人构建行为约定

本仓库用于纯本地 Windows 个人自用构建，以下行为与上游默认值不同：

## 打包与分发（Windows + Inno Setup 6）

- 桌面端仅面向 Windows（x64 / arm64）构建，移除 macOS / Linux 打包目标及 `electron-updater` 自动更新链路。
- 使用 `electron-builder --win --dir` 生成解包目录（`win-unpacked` / `win-arm64-unpacked`），再由 Inno Setup 6（默认 `D:\Application\DailyUse\Inno Setup 6\ISCC.exe` 或 `INNO_SETUP_ISCC`，脚本 `packages/desktop/build/installer.iss`，入口 `pnpm --filter @zcode/desktop run package:inno`）编译安装包。

## 登录与账号服务

- 移除官方 ZCode 账号登录、Token 刷新、Coding Plan / Start Plan、加油包、营销触达、客户端灰度配置与官网收银台跳转；首次启动直接进入本地工作区。
- 保留用户自行添加的 API Key / 自定义模型供应商、第三方 MCP OAuth、Bot 及 SSH / WSL / Docker 远程连接。

## 网络、遥测与远端能力

- 完全移除上游 `@zcode/telemetry`、对话级埋点、云端对话分享、语音输入、日志反馈工单与手机 Web 远控 relay。
- 保留独立本地 Web Server（`packages/server`、`packages/zcode-server-cli`、`packages/web`）、插件市场/本地插件、MCP、Skills、Automation / Cron 与 Dynamic Workflows；默认不上传任何本地日志或遥测数据。

## 上下文引擎与提示词增强

- Context Engine 见 [context-engine.md](context-engine.md)，Prompt Enhancer 见 [prompt-enhancer.md](prompt-enhancer.md)。
- 索引与增强均不引入 Python、Docker、外部向量库或原生 C++ 依赖。

## 数据库

- 独立版从空库直接创建当前完整结构，不执行上游历史迁移、回填或降级兼容。
- Host 使用 tasks.sqlite，CLI 使用 sessions.sqlite；旧上游数据库不参与启动。
- schema 身份、版本和实际结构必须匹配；未知结构明确拒绝，后续独立版升级另行设计。
- 完整规则见 [独立构建数据库基线](desktop/local-database-baseline.md)。
