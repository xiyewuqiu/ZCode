# Contracts 契约

## 边界与公开入口

`@zcode/contracts` 只承载 CLI、adapter 和 runtime 之间的公开类型、端口与可复用验证器，不拥有协议状态、runtime session 状态或 backend 生命周期。根入口 `src/index.ts` 是包的完整公开面；`@zcode/contracts/interfaces` 只提供 interfaces 目录的显式 barrel；`@zcode/contracts/browser-control` 保持 Browser control 子路径 ABI。新增 public interface 必须同时接入对应 barrel，不通过深层私有路径让调用方绕过公开入口。

## Browser control 单一事实源

Browser-use 的 wire 类型、Zod runtime schema、viewport 常量和默认值以 `@zcode/shared` 为唯一事实源。contracts 不维护第二份 Browser 类型镜像；`browser-control.port.ts` 只 re-export shared 的 Browser contract，并保留 CLI 进程独有的 `BrowserControlExecuteInput`、`BrowserControlListInput`、`BrowserChildSessionTabOwner` 和 `BrowserControlPort`。

因此导航命令、Playwright action、录制 options/artifacts/jobs、snapshot、response、viewport 和 backend discovery/session context 必须使用同一批 shared schema 做 runtime validation。调用方不能只依赖 TypeScript 类型绕过 `browserCommandSchema`、`browserCommandResultSchema` 或对应的 backend/snapshot/recording schema。

Browser 请求的身份固定为扁平的 `(browserId, browserGeneration)`：`browserId` 是精确 runtime backend identity，`browserGeneration` 是 connection generation。旧 generation 的请求必须 fail closed，不能因为 session、workspace 或 backend family 相同而漂移到新连接。

## Context Source 兼容边界

`ResolvedUserInstructions.filePath` 是历史兼容原键，表示 deterministic primary source path；现有 caller 和文档依赖它，不能重命名为 `path`。`sources[]` 只是多来源扩展，不取代顶层的 `filePath`、`fileName`、`content`、大小和截断字段。contracts 只声明这些数据边界，不拥有文件读取、合并或 context 生命周期。

## 状态所有权

contracts 的接口和 schema 是无状态公开契约。Browser backend、session、lease、generation、协议请求和 runtime 运行状态分别由对应 adapter、host、runtime 或协议层持有；本包不得复制这些状态，也不得用 schema 导出伪造状态转换。任何行为变更先更新对应契约说明，再修改实现和调用方。
