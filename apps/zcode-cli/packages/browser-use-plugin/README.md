# Browser Use

The official built-in ZCode plugin for browser automation. It ships the browser-client bootstrap module, skill, and documentation/capability manifests; the shared `node_repl` MCP server is provided by `@zcode/node-repl-host`.

## What it provides

- `node_repl` MCP server (provided by `@zcode/node-repl-host`) — exposes a single `js` tool, which the model sees as `mcp__node_repl__js`. Shared with Computer Use, so its model-facing text is scoped to both official capabilities. (`js_reset` and `js_add_node_module_dir` were removed on 2026-09-18 along with the moduleDirs machinery: every `js` call already starts fresh, and module search roots are the host's job to inject, not the model's to configure. Imports are limited to `node:*` builtins and absolute `file://` URLs under the skill root.)
- `scripts/browser-client.mjs` — explicitly bootstraps `agent.browsers` inside each fresh `js` kernel; BrowserControl tabs, not JavaScript globals, provide continuity.
- No Computer Use SDK copy — `scripts/computer-use-client.mjs` and `docs/computer-use.md` belong to `@zcode/zcode-cua-plugin`; the node_repl host loads them from the CUA plugin root.
- `control-browser` skill — tells the agent how to bootstrap and drive an advertised ZCode browser backend (Desktop IAB, the user's own Google Chrome or Microsoft Edge through the ZCode extension, or CLI-managed headless CDP), select a browser and read `browser.documentation()` once, use the Playwright DOM snapshot→locator→act workflow, observe controlled and user tab registries together after a possible popup action, and request screenshots only for visual evidence.
- `web-gui-tester` skill — layers a pure-GUI black-box testing workflow on top of `control-browser`, requiring Browser Use semantic evidence plus inspected screenshots while respecting current console, upload, and runtime capability boundaries.

The IAB runtime is provided by the desktop host. The extension runtime is also provided by the desktop host: Desktop main talks to the ZCode browser extension in the user's Chrome or Edge, and the extension itself ships with Desktop, not with this plugin; this plugin only carries its model docs (`docs/chrome-extension.md`). The managed headless CDP runtime is provided only by an explicitly opted-in CLI process. The plugin assets define the model guidance and the effective runtime object graph; unsupported members are removed by the manifest interpreter instead of failing after invocation.
