# 个人构建行为约定

本仓库用于纯本地 Windows 个人自用构建，以下行为与上游默认值不同：

## 打包与分发（Windows + Inno Setup 6）

- 桌面端仅面向 Windows（x64 / arm64）构建，移除 macOS / Linux 打包目标及 `electron-updater` 自动更新链路。
- 使用 `electron-builder --win --dir` 生成解包目录（`win-unpacked` / `win-arm64-unpacked`），再由 Inno Setup 6（默认 `D:\Application\DailyUse\Inno Setup 6\ISCC.exe` 或 `INNO_SETUP_ISCC`，脚本 `packages/desktop/build/installer.iss`，入口 `pnpm --filter @zcode/desktop run package:inno`）编译安装包。
- 运行时依赖采用单源白名单闭包机制：`packages/desktop/package.json` 仅保留桌面端真正需要的生产依赖（UI、`react`、`playwright-core`、`@modelcontextprotocol/*` 等构建期或测试期依赖不混入 `app.asar`）；打包通过 `beforeBuild: () => false` 跳过全量依赖遍历，并在 `beforePack` 按共享 manifest 组装最小 `node_modules` 闭包一次性写入 `app.asar`（`@vscode/tree-sitter-wasm` 仅保留 Context Engine 支持的 6 种语法 WASM、`web-tree-sitter` 仅保留运行时、`node-pty` 仅保留目标平台 `prebuilds` 与 `lib`、Playwright 仅随包携带单文件 `injectedScriptSource.js`）。
- 随包 `bundled-agents/<platform>/glm` 在 Windows 下跳过 macOS 专属 `ios-simulator-plugin`，并与桌面端共用 Context Engine WASM 裁剪规则。

## 界面资源加载

- 界面默认仅同步打入简体中文（`zh-CN`）与英文（`en-US`）语言包，其余 8 种界面语言改为按需动态分包懒加载，避免窗口冷启动同步解析全量多语言词典。

## 登录与账号服务

- 移除官方 ZCode 账号登录、Token 刷新、Coding Plan / Start Plan、加油包、营销触达、客户端灰度配置与官网收银台跳转；首次启动直接进入本地工作区。
- 保留用户自行添加的 API Key / 自定义模型供应商、第三方 MCP OAuth、Bot 及 SSH / WSL / Docker 远程连接。

## 网络、遥测与远端能力

- 完全移除上游 `@zcode/telemetry`、对话级埋点、云端对话分享、语音输入、日志反馈工单与手机 Web 远控 relay。
- 保留独立本地 Web Server（`packages/server`、`packages/zcode-server-cli`、`packages/web`）、插件市场/本地插件、MCP、Skills、Automation / Cron 与 Dynamic Workflows；默认不上传任何本地日志或遥测数据。

## 上下文引擎与提示词增强

- Context Engine 见 [context-engine.md](context-engine.md)，Prompt Enhancer 见 [prompt-enhancer.md](prompt-enhancer.md)。
- 索引与增强均不引入 Python、Docker、外部向量库或原生 C++ 依赖。

## 数据库与迁移

- 独立版从空库直接创建当前完整结构，不执行上游历史迁移、回填或降级兼容。
- 移除 `restore-legacy-sessions-plugin` 与旧版子代理迁移逻辑（`subagentMarkdownMigration` / `subagent-state-migration`）。
- Host 使用 tasks.sqlite，CLI 使用 sessions.sqlite；旧上游数据库不参与启动。
- schema 身份、版本和实际结构必须匹配；未知结构明确拒绝，后续独立版升级另行设计。
- 完整规则见 [独立构建数据库基线](desktop/local-database-baseline.md)。
