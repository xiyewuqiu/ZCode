import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry = "/packages/ui/test/browser/manual-review/pending/mcp-directory-refresh.fixture.tsx";
let server, browser, origin;
before(async () => {
  server = await createServer({
    root,
    configFile: false,
    plugins: [react(), tailwindcss(), {
      name: "mcp-directory-refresh",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/fixture?")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(await vite.transformIndexHtml(req.url,
            `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`,
          ));
        });
      },
    }],
    resolve: { alias: { "@": join(root, "packages/ui/src") } },
    optimizeDeps: { entries: [entry.slice(1)] },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch(process.env.CHROME_EXECUTABLE_PATH
    ? { executablePath: process.env.CHROME_EXECUTABLE_PATH } : { channel: "chrome" });
});
after(async () => {
  await browser?.close();
  await server?.close();
});

const path = "/fixture/project";
const digest = "a".repeat(64);
function directory(name = "sample") {
  return { servers: [{
    name, source: "zcodeagentmcp", scope: "workspace", projectPath: path, enabled: true,
    config: { type: "http", url: `https://example.invalid/${name}` },
  }] };
}
function snapshot(toolCount, name = "sample", override = {}) {
  return { statuses: { [name]: {
    status: "connected", transport: "http", toolCount, updatedAt: "2026-12-28T00:00:00Z",
    workspaceTrust: {
      trusted: true, configuredEnabled: true, transport: "http", declarationDigest: digest,
      display: "{}", sourcePaths: [".zcode/config.json"],
    },
    ...override,
  } } };
}

async function withDirectory(run, compact = false) {
  const page = await browser.newPage({ viewport: { width: compact ? 390 : 1100, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const calls = () => page.evaluate(() => window.directory.requests);
  const respond = (index, result, error) => page.evaluate(
    (args) => window.directory.respond(...args), [index, result, error],
  );
  const select = (target) => page.evaluate((next) => window.directory.select(next), target);
  const projection = () => page.evaluate(() => window.directory.projection());
  const refresh = page.getByTestId("mcp-settings-refresh");
  const row = page.getByTestId("mcp-server-row-sample");
  const trust = page.getByTestId("mcp-workspace-trust-sample");
  const confirm = page.getByTestId("confirm-dialog-confirm");
  async function expectCall(index, service, kind) {
    await page.waitForFunction((i) => window.directory?.requests.length > i, index);
    const request = (await calls())[index];
    assert.equal(request.service, service);
    assert.equal(request.kind, kind);
    assert.equal(request.params.workspacePath, path);
    return request.params;
  }
  async function ready(index, service) {
    await expectCall(index, service, "load");
    await respond(index, directory());
    const params = await expectCall(index + 1, service, "list");
    assert.deepEqual(params.mcpServers.map((item) => item.name), ["sample"]);
    await respond(index + 1, snapshot(4));
    await row.waitFor();
    assert.equal(await row.getAttribute("data-mcp-tool-count"), "4");
    return params.workspaceIdentity;
  }
  try {
    await page.goto(`${origin}fixture?${compact ? "compact" : "desktop"}`);
    await expectCall(0, "A", "load");
    await run({ page, calls, respond, select, projection, refresh, row, trust, confirm, expectCall, ready });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

test("MCP 首载同代合并，A→B→A 和同键换服务不借用旧读取或收尾", () =>
  withDirectory(async ({ page, calls, respond, select, projection, expectCall, ready }) => {
    const join = () => page.evaluate(() => window.directory.joinRead());
    await join();
    assert.equal((await calls()).length, 1);
    await select("B");
    await expectCall(1, "B", "load");
    await select("A");
    await expectCall(2, "A", "load");
    await respond(0, directory("obsolete"));
    assert.deepEqual(await projection(), { service: "A", names: [], snapshots: [] });
    await select("replacement");
    await expectCall(3, "replacement", "load");
    await respond(2, directory("old-service"));
    await respond(1, null, "old-failure");
    await join();
    assert.equal((await calls()).length, 4);
    assert.deepEqual(await projection(), { service: "replacement", names: [], snapshots: [] });
    await ready(3, "replacement");
    assert.deepEqual(await projection(), { service: "replacement", names: ["sample"], snapshots: ["sample"] });
  }));

test("MCP A 重读迟到不触发校验，B 刷新失败不提交旧列表，重试仍可用", () =>
  withDirectory(async ({ ready, refresh, select, expectCall, respond, projection, calls, row }) => {
    const a = await ready(0, "A");
    await refresh.click();
    await expectCall(2, "A", "load");
    await select("B");
    const b = await ready(3, "B");
    assert.notEqual(a, b);
    await refresh.click();
    await expectCall(5, "B", "load");
    await respond(2, directory("old-a"));
    assert.ok(await refresh.isDisabled());
    assert.equal((await projection()).service, "B");
    await respond(5, null, "read-failed");
    assert.ok(await refresh.isEnabled());
    assert.equal((await calls()).length, 6);
    await refresh.click();
    await expectCall(6, "B", "load");
    await respond(6, directory());
    assert.equal((await expectCall(7, "B", "list")).workspaceIdentity, b);
    assert.ok(await refresh.isDisabled());
    await respond(7, snapshot(8));
    assert.ok(await refresh.isEnabled());
    assert.equal(await row.getAttribute("data-mcp-tool-count"), "8");
  }));

for (const replacement of [false, true]) {
  test(`MCP 手动校验在途${replacement ? "服务换代" : "A→B→A"}，仅当前失败可提示`, () =>
    withDirectory(async ({ page, ready, refresh, expectCall, respond, select, projection, row }) => {
      const original = await ready(0, "A");
      await refresh.click();
      await expectCall(2, "A", "load");
      await respond(2, directory());
      await expectCall(3, "A", "list");
      const current = replacement ? "replacement" : "A";
      if (!replacement) {
        await select("B");
        await expectCall(4, "B", "load");
      }
      await select(current);
      const index = replacement ? 4 : 5;
      await expectCall(index, current, "load");
      assert.deepEqual(await projection(), { service: current, names: [], snapshots: [] });
      if (!replacement) await respond(4, directory("obsolete-b"));
      await respond(index, directory());
      await refresh.click();
      await expectCall(index + 1, current, "load");
      await respond(index + 1, directory());
      // 既有状态队列等待旧轮结束，只补跑当前目录的最新请求。
      await respond(3, snapshot(99), replacement ? "stale-status" : undefined);
      const params = await expectCall(index + 2, current, "list");
      assert.equal(params.workspaceIdentity, original);
      assert.ok(await refresh.isDisabled());
      assert.notEqual(await row.getAttribute("data-mcp-tool-count"), "99");
      await respond(index + 2, null, "current-status");
      await page.getByText(/current-status/).waitFor();
      assert.equal(await page.getByText(/stale-status/).count(), 0);
      assert.ok(await refresh.isEnabled());
    }));
}

test("MCP 撤销只读状态，不沿用授权地址、工具数或审核权限", () =>
  withDirectory(async ({ page, ready, trust, confirm, expectCall, respond, row, calls }) => {
    const workspaceIdentity = await ready(0, "A");
    await trust.click();
    await confirm.click();
    assert.deepEqual(await expectCall(2, "A", "trust"), {
      workspaceIdentity, workspacePath: path, serverName: "sample", declarationDigest: digest, trusted: false,
    });
    await respond(2, { accepted: true });
    assert.equal((await expectCall(3, "A", "list")).mode, "status");
    // Host 的审核结果覆盖连接状态，但旧连接可在快照中留下 authorization；它不是新准入。
    await respond(3, snapshot(0, "sample", {
      status: "untrusted", workspaceTrust: undefined,
      authorization: {
        type: "oauth_authorization_code", authorizationUrl: "https://example.invalid/obsolete",
        startedAt: "2026-12-28T00:00:00Z",
      },
    }));
    assert.equal(await row.getAttribute("data-mcp-status"), "untrusted");
    assert.equal(await row.getAttribute("data-mcp-tool-count"), "0");
    assert.equal(await row.locator('[data-mcp-trusted="false"]').count(), 1);
    assert.ok(await trust.isDisabled());
    assert.equal(await row.getByRole("switch").getAttribute("aria-checked"), "true");
    assert.equal(await page.getByTestId("mcp-open-authorization-button-sample").count(), 0);
    await page.evaluate(() => window.directory.focus());
    assert.equal((await calls()).length, 4);
  }, true));

test("MCP 同键换服务撤销旧审核；卸载后自动状态不能写回 store", () =>
  withDirectory(async ({ ready, trust, confirm, select, expectCall, respond, projection, calls }) => {
    await ready(0, "A");
    await trust.click();
    await confirm.waitFor();
    await select("replacement");
    await confirm.waitFor({ state: "detached" });
    await expectCall(2, "replacement", "load");
    await respond(2, directory());
    await expectCall(3, "replacement", "list");
    await select(null);
    await respond(3, snapshot(90));
    assert.deepEqual((await projection()).snapshots, []);
    assert.equal((await calls()).length, 4);
  }));
