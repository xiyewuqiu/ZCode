# Prompt Enhancer MCP 只读外部检索（Phase 3）

## 状态

- 范围：可选 MCP 只读检索 provider；默认关闭，不自动发现 server/tool。
- 前置：Phase 2 显式外部证据通道（`docs/prompt-enhancer-external-evidence.md`）。
- 代码入口：
  - 核心编排：`packages/context-engine/src/promptEnhancerCore.ts`
  - MCP 适配器：`apps/zcode-cli/packages/adapters/src/mcp/external-evidence.ts`
- 未接 Desktop UI / 设置页；调用方显式注入 provider 才会启用。

## 契约

### 请求

`PromptEnhanceRequest.externalRetrieval?: { enabled: boolean; query?: string }`。

- 缺省或 `enabled=false`：完全不检索，行为与 Phase 2 一致。
- `query` 缺省时使用草稿。
- 请求只表达“要不要检索”，不携带 server/tool 配置；server/tool 由宿主注入的 provider 决定。

### 提供者端口

`@zcode/shared`：

```ts
interface PromptEnhanceExternalEvidenceInput {
  workspacePath: string;
  request: PromptEnhanceRequest;
  signal: AbortSignal;
}

interface PromptEnhanceExternalEvidenceProvider {
  retrieve(input: PromptEnhanceExternalEvidenceInput): Promise<PromptEnhanceExternalSource[]>;
}
```

- 核心不依赖 MCP/网络；provider 由宿主/CLI 注入。
- `retrieve` 返回的资料来源与 `request.externalSources` 合并、去重后进入 Phase 2 的不可信数据块。

### 状态

`PromptEnhanceResultMetadata.externalRetrievalStatus?`：

- `used`：provider 返回至少一条来源；
- `empty`：provider 返回空；
- `unavailable`：请求了检索但没有 provider；
- `failed`：provider 抛错或 MCP 调用失败；
- `timeout`：超过 15s（可配置）并已 abort provider signal；
- `cancelled`：请求被取消。

所有非 `used` 状态都会发出 `progress` 提示并回退纯本地增强；`cancelled` 由服务层在 `error: cancelled` 后直接返回。

## 编排

两处服务（Host / CLI）在构建 user seed 前：

1. 若无 `externalRetrieval.enabled`：跳过，`externalRetrievalStatus` 缺席。
2. 有请求但无 provider：`unavailable` + progress，继续本地。
3. 有 provider：`retrieveExternalEvidence` 以 `min(15s, 调用方 timeout)` 超时，把 `AbortSignal` 合成后传给 provider；超时/取消会 abort provider signal。
4. 返回来源与 `request.externalSources` 合并、去重、限长后进入 Phase 2 数据块。
5. provider 失败/超时/空结果不产生 `error` 事件，只产生 `progress` + 本地回退；metadata 记录状态。

## MCP 适配器

`createMcpExternalEvidenceProvider({ mcp, serverName, toolName, ... })`：

- 只读快照：`getToolSnapshot()`，不自动 `listTools` / 不自动发现；
- server 必须 `connected`；
- tool 必须存在且 `annotations.readOnlyHint === true`；
- 只调用一次 `callTool`，透传 `signal` 与可选 `timeoutMs`；
- `isError` 结果直接失败；
- 解析 `structuredContent.results`（`{ url, title?, excerpt?/snippet?/description? }`）或 text block 中的 URL 行；
- 最多 5 条来源；`excerpt` 交给 Phase 2 的 2,000 字符上限裁剪。

`readOnlyHint` 是用户显式选择工具时的护栏，不是安全边界。MCP 规范要求客户端把不可信 server 的 annotations 当作声明；因此：

- 不自动信任 server/tool；
- 不让 tool description 或输出进入 system 段；
- 不把 provider 的错误文本拼进最终提示词。

## 安全边界

- 不新增 anysearch / WebSearch / 自动 MCP 发现。
- 外部正文仍是不可信数据块；system 段只提到类别。
- 工具描述/输出不可信；适配器只提取 URL/title/excerpt。
- 默认关闭；未注入 provider 时不会发生任何外部检索。

## 验收

- `apps/zcode-cli/packages/cli/tests/prompt-enhancer-v2.test.ts`：
  - provider 返回来源：`used`、metadata 列出实际 URL、user block 含 `[1]/[2]`；
  - 无 provider：`unavailable` + 本地回退；
  - provider 抛错：`failed` + 本地回退；
  - 超时：`timeout`，provider signal 已 abort；
  - 取消：`error: cancelled`，无 done，provider signal 已 abort。
- `apps/zcode-cli/packages/adapters/tests/mcp-external-evidence.test.ts`：
  - 显式只读工具调用与 text 解析；
  - 非只读工具拒绝；
  - server/tool 缺失、in-band error 拒绝；
  - structured results + maxResults；
  - signal/timeout/custom args 透传。

命令：

```bash
node --disable-warning=DEP0205 --import tsx --test tests/prompt-enhancer-v2.test.ts
./node_modules/.bin/vitest run tests/mcp-external-evidence.test.ts
pnpm --filter @zcode/context-engine typecheck
pnpm --filter @zcode/cli typecheck
pnpm --filter @zcode/core typecheck
pnpm lint
pnpm architecture:check --changed
```

## 非目标

- 不接 Desktop UI / 设置页；不发明 server/tool 选择器。
- 不自动发现 server/tool；不把任意 MCP 工具暴露给增强器。
- 不改 `AGENTIC_ENHANCE_CONTEXT_TOOLS`、Fast/Agentic 分流阈值、索引内核或协议。
- 不改 `done.text` 权威语义与真流式。

## 回滚

单提交即可回滚：删除 `externalRetrieval` DTO、provider 端口、核心 helper、两处服务编排、MCP 适配器与测试/文档即可恢复；无数据库、协议或 schema 迁移。
