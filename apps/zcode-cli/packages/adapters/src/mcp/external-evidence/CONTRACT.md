# CONTRACT: cli-mcp-external-evidence

## 用途

把显式选择的 MCP 只读搜索工具包装为 `PromptEnhanceExternalEvidenceProvider`。

## 输入

- `mcp`: `Pick<McpPort, "callTool" | "getToolSnapshot">`
- `serverName` / `toolName`: 调用方显式选择，不做自动发现
- 可选 `buildArguments` / `timeoutMs` / `maxResults`

## 输出

`retrieve()` 返回 `PromptEnhanceExternalSource[]`，只含 URL/title/retrievedAt/excerpt。

## 边界

- server 必须 connected；tool 必须存在且 `annotations.readOnlyHint === true`。
- `readOnlyHint` 是护栏，不是安全边界；MCP 规范要求把不可信 server 的 annotations 当作声明。
- 不把工具描述或输出放进 system 段；服务层只把来源作为 Phase 2 的不可信数据块。
- 只调用一次 `tools/call`，透传 signal/timeout；失败以 `McpExternalEvidenceError` 返回分类。
