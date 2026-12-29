# @zcode/node-repl-host

`node_repl` 的共享宿主：JS 执行面（只有 `js` 一个工具）与两个领域
bridge（Browser Use、Computer Use）都在这里。

## 为什么它是独立包

宿主是**官方能力共用的**，不属于任何一个插件。它过去长在 `browser-use-plugin` 里，后果是：

- 改 Computer Use 必须动 browser-use 这个包；
- CUA 的 SDK 与文档在 browser-use 里各有一份手工维护的副本；
- `resolveBuiltInNodeReplMcpServers` 只在 browser-use 的 rootPath 下找宿主产物，
  browser-use 包一旦缺失，即便 CUA 自己启用也拿不到宿主。

注册侧本来就已经收在 CLI 核心（`bootstrap/src/app/built-in-node-repl.ts`，判据是
「bua 或 cua 任一启用」），缺的一直是**产物归属**。这个包把源码归位。

## 产物归属与打包

`dist/mcp/server.js` 由本包自己的 `scripts/build.mjs` 从 `src/server.ts` 打包产出，并写出
`dist/build-identity.json`（内嵌的 CUA Helper build id 发生变化时供 bootstrap 复核 seed 缓存）。
SEA / 桌面 seed 清单把 `node-repl-host` 作为独立官方插件单元
（`OFFICIAL_NODE_REPL_HOST_PLUGIN_NAME` / `OFFICIAL_NODE_REPL_HOST_REQUIRED_SEED_PATHS`）携带该产物，
`resolveBuiltInNodeReplMcpServers` 从注册结果中的 `OFFICIAL_NODE_REPL_HOST_PLUGIN_ID` 解析宿主。

browser-use 的构建只产出自己的 `scripts/browser-client.mjs`；CUA 的
`scripts/computer-use-client.mjs` 与文档归 `zcode-cua-plugin`（`OFFICIAL_CUA_REQUIRED_SEED_PATHS`）。
宿主产物不再借道 browser-use 插件根目录。
