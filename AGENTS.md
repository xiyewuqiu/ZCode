## 核心原则

- 新增或修改行为前，先更新对应 spec；目录不存在时按需创建。先明确产品规则、状态所有者、接口和验收场景，再实现代码。
- 以当前检出的源码、`package.json` 和架构策略为准。说明中只保留当前仓库提供的功能、命令和文件；删除功能时同步清理指令和技能中的引用。
- 面向 AI 接管：仓库必须自证。改指令、脚本或文档结构前读 [指令契约](docs/ai/instruction-contract.md)；文档里写的 `pnpm <script>` 必须真实存在（`pnpm check:doc-scripts` 检查），已移除功能的 spec 用 `⛔` 标明身份，退役命令登记替代入口。
- 定位问题时，未明确要求修改代码就先调查原因。结合源码、日志和运行时证据，区分已确认原因与待验证假设。
- 保留与任务无关的本地改动，不自行恢复已移除的模块或内部依赖。

## 命令与仓库结构

开工前运行 `node scripts/check-workspace-freshness.mjs` 检查基线。Node 版本以 `mise.toml` 为准。

以下命令从仓库根目录执行：

| 用途             | 命令                                                |
| ---------------- | --------------------------------------------------- |
| 类型检查         | `pnpm typecheck`                                    |
| Lint             | `pnpm lint` / `pnpm lint:fix`                       |
| 格式检查         | `pnpm fmt:check`（当前未接入 CI 门禁，见验证门禁规格） |
| 桌面开发         | `pnpm dev:desktop`                                  |
| Web 开发         | `pnpm dev:web`                                      |
| 本地推送守卫     | `pnpm verify:pre-push`（零依赖静态检查，不装依赖）  |
| 复现 CI 全量验证 | `pnpm verify:ci`（需已安装依赖，仅用于排查 CI 失败） |
| 文档命令校验     | `pnpm check:doc-scripts`（文档里的 pnpm 命令必须存在） |
| 架构检查         | `pnpm architecture:check --changed`                 |
| 模块阅读包       | `pnpm architecture:context <module-id>`             |
| 未使用依赖与导出 | `pnpm knip`                                         |
| 导出引用查询     | `pnpm dep:refs --list-exports <file>`               |

验证分工见 [验证门禁规格](docs/ci/verify-gate.md)：**本地只跑零依赖静态守卫，类型检查、
Lint、schema、架构检查、工程测试、CLI 测试与工作区构建全部由 GitHub Actions 的
`Verify` 工作流执行**。本地不安装依赖、不构建。本地通过只代表静态一致性没问题，
远程结论才是权威结论；用 `gh run list --workflow verify.yml` 查看。
格式检查（`fmt:check`）当前既不进本地守卫也不进 CI——基线 8704 个文件未格式化，
接入会让门禁永久变红；恢复前提见验证门禁规格。

App 业务单测已退役，不新增或恢复 App 业务单测 test/spec 或 `contract.test.ts`；保留 CLI、CUA、E2E、浏览器验收和工程门禁测试。工程 Vitest 使用 `pnpm test:engineering <文件>`，受影响工程测试由 CI 执行 `pnpm test:engineering:affected --scope push`，CLI/CUA 使用各包独立入口，不默认在本地全量。范围见 [测试规格](docs/testing/unit-test-quality.md)，推送合同见 [pre-push 说明](docs/testing/pre-push-hook.md)。

测试入口以目标包当前的 `package.json` 和实际测试文件为准，不假定存在统一的单测或 E2E 命令。

- `packages/desktop`：Windows Electron main、host、renderer 与 Inno Setup 打包脚本（`build/installer.iss`）。
- `packages/web`、`packages/server`：独立本地 Web 客户端与服务端。
- `packages/ui`：共享 React 组件、hooks 与 Zustand store。
- `packages/services`：业务服务；`packages/rpc`：RPC 框架。
- `packages/shared`：共享协议与类型；`packages/client`：Agent 客户端 SDK。
- `apps/zcode-cli`：Agent CLI 与运行时。
- `CONTEXT.md`：插件商店领域词汇；修改相关 UI 前阅读。
- `DESIGN.md`：UI 设计规范；修改 UI 前阅读。

## 实现与验证

- 代码改动使用 `.agents/skills/architecture-governance/SKILL.md`，先运行架构检查，再读取目标模块的受控上下文。
- 避免重复状态和多条写入路径。明确唯一所有者、接口、依赖方向、事件顺序与幂等边界，不能用超时掩盖同步问题。
- App 行为改动先更新 spec，确定 E2E、浏览器验收或可重复运行时场景；交互改动先维护 E2E 再改实现。工程工具、CLI/CUA 先补其回归测试。实际执行必要验证，未执行或环境受限时如实说明。
- 修复 bug 时用中文注释说明原因和修复依据。发现设计缺陷时先与用户对齐，不不断增加兜底分支。
- PR 描述须说明背景、设计意图与修改前后行为；包含 bugfix 时逐项说明触发场景、根因证据、修复机制及回归验证，并尽量关联已有工单链接。未确认的根因或引入提交如实标注，不根据模块或时间接近推断归因。
- 涉及状态、时序、远端或异步同步的方案，用图展示所有者及事件顺序。
- 验证以 `Verify` 工作流为准：推送后必须确认对应 run 通过，报告真实结论，不将失败或未跑完写成通过。本地用 `pnpm verify:pre-push` 做零依赖静态守卫；本地不装依赖、不构建、不跑 tsc/Lint/测试。
- 修改 React 组件或 hooks 后，检查 `Verify` 中 Lint 任务的 `react/exhaustive-deps` 和 `react/rules-of-hooks` 诊断。复核本次改动新增及相关的缺失、多余、不稳定依赖与调用位置诊断，不能因仅告警或退出码为 0 就忽略，也不机械补齐整个对象依赖或禁用规则。被根配置忽略的文件须按 [React Hooks 检查](docs/testing/react-hooks-lint.md) 补做专项扫描；渲染问题仍须运行时验证。
- 本地守卫脚本（`scripts/verify-local.mjs` 及其 `LOCAL_CHECKS` 项）只能依赖 `node:` 内置模块与仓库内相对路径；需要 `node_modules` 的检查一律放 CI。
- 使用异步文件和网络 IO；跨包导入使用公开入口，遵守现有路径别名。
- 禁止 UI 直接调用 Repo、Service 引用 Runtime 具体实现、跨域导入实现细节及循环依赖。

## UI 与平台边界

- 遵守 `DESIGN.md`，复用已有组件，兼顾桌面端与独立 Web 的布局、交互、主题和国际化。
- 组件通过 `packages/ui/src/hooks/` 访问服务；平台操作通过 `IPlatformService`（`packages/shared/src/platform.ts`），不直接调用 `window.zcode`。
- 通过依赖注入处理 Desktop、独立 Web、本地和 SSH/WSL/Docker 远程环境的差异，桌面端面向 Windows 打包。
- Zustand 状态位于 `packages/ui/src/store/`。广播同步的主题、语言等字段需要防止回环；UI 局部状态不应被误当作服务端事实。
- hooks 中含 JSX 的文件使用 `.tsx`。

## 进程、协议与远程控制

- Desktop app 通过 stdio 与 Agent 通信。协议改动同步更新 `packages/shared/src/zcode-protocol/index.ts`，提供严格类型与运行时校验。
- Main 负责窗口、原生操作、进程调度和消息转发，不承载 task/session 业务状态。
- 每个窗口使用一个 window-scoped Local Host；本地 workspace 共享该 Host。远程 workspace 由窗口内的连接注册表管理，不另建 Desktop Remote Host。
- 已接受的 busy/running 输入由 CLI/runtime `CommandInbox` 串行 admission；Renderer 只保留未提交草稿与 pending optimistic overlay，Host owner/lease 负责路由。
- 保留 owner/lease、跨 Host 路由和 stale run 防护，不能仅根据单一路径删除边界判断。

## Workspace Identity

- `workspaceIdentity` 用于身份隔离，`workspacePath` 用于文件操作、命令 cwd、Git 和路径展示。
- 身份 key 统一为 `workspaceIdentity?.trim() || workspacePath`，适用于去重、绑定、缓存、队列、持久化和请求关联。
- 远程链路贯穿传递 `workspaceIdentity` 与 `remoteSessionId`，不得仅按路径匹配。
- 新接口保留本地路径 fallback；远程 identity 复用现有构造和解析工具，不在业务代码中手写格式。

## 日志

- UI 使用 `packages/ui/src/logger.ts`，不直接使用 `console.log` 或 `window.zcode?.log`。
- Agent/session/runtime 相关服务日志使用 `createServiceLogger(scope)`（`packages/services/src/logger/serviceLogger.ts`）。
- `debug` 用于协议原始数据、流式 chunk 和逐条工具更新等高频诊断，生产环境不落盘。
- `info` 用于进程和会话生命周期、权限结果、一次性初始化等生产可用事件。
- `warn` 用于可恢复异常；`error` 用于崩溃、握手失败、鉴权丢失等不可恢复错误。
- 不在日志、示例或提交中写入凭据、真实用户数据和内部服务地址。
