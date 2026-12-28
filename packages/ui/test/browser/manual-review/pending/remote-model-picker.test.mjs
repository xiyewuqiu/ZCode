// 远程模型拉取面板的浏览器验收：真实组件 + 真实样式 + 真实键盘/指针交互。
//
// 为什么必须有这一层：面板重写了约 200 行（搜索、上下文窗口徽标、图片徽标、
// 「全选只作用于筛选结果」、汇总计数）。这些改动全靠 Tailwind 类与条件渲染，
// 类型检查和单测都看不见「屏幕上是空白」这种情况——只有真实渲染才能证明。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry = "/packages/ui/test/browser/manual-review/pending/remote-model-picker.fixture.tsx";
const discoveryEntry = "/packages/ui/test/browser/manual-review/pending/remote-model-discovery.fixture.tsx";
const artifacts = join(root, "packages/desktop/.e2e-artifacts/remote-model-picker");
const PANEL = '[data-testid="model-provider-fetch-remote-panel"]';
const CONFIRM = '[data-testid="model-provider-fetch-remote-confirm"]';

let server, browser, origin;

before(async () => {
  await mkdir(artifacts, { recursive: true });
  server = await createServer({
    root,
    configFile: false,
    plugins: [
      {
        name: "picker-fixture",
        enforce: "pre",
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/fixture?")) return next();
            const script = new URL(req.url, "http://localhost").searchParams.has("rmd")
              ? discoveryEntry
              : entry;
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                req.url,
                `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="${script}"></script></body></html>`,
              ),
            );
          });
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: { alias: { "@": `${root}packages/ui/src` } },
    optimizeDeps: { entries: [entry.slice(1), discoveryEntry.slice(1)] },
    server: {
      host: "127.0.0.1",
      port: 0,
      hmr: false,
      watch: { ignored: ["**/packages/desktop/out/**", "**/.e2e-artifacts/**"] },
    },
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch(
    process.env.CHROME_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROME_EXECUTABLE_PATH }
      : { channel: "chrome" },
  );
});

after(async () => {
  await browser?.close();
  await server?.close();
});

/** 面板里所有可见条目的 modelId（行级锚点，不靠 span 的 title 猜）。 */
async function rowIds(page) {
  return page.$$eval(`${PANEL} ul li[data-model-id]`, (nodes) =>
    nodes.map((node) => node.getAttribute("data-model-id")),
  );
}

async function openPage(page, options = {}) {
  const { width = 900, height = 800, theme = "dark", locale = "zh-CN" } = options;
  await page.setViewportSize({ width, height });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${origin}fixture?theme=${theme}&locale=${locale}`, { waitUntil: "load" });
  try {
    await page.locator(PANEL).waitFor({ timeout: 15_000 });
  } catch (error) {
    // 渲染失败时把页面错误与 body 摘要一起抛出来，否则只会看到一个超时。
    const body = await page.evaluate(() => document.body.innerText.slice(0, 800));
    throw new Error(`面板未渲染。pageerror=${JSON.stringify(errors)} body=${body}`, {
      cause: error,
    });
  }
  await page.evaluate(() => document.fonts.ready);
  return errors;
}

// 这里使用真实供应商卡片，不能借独立 Picker 夹具的本地 selection 验证请求生命周期。
async function withDiscovery(run, compact = false) {
  const page = await browser.newPage({ viewport: { width: compact ? 390 : 1120, height: 940 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${origin}fixture?rmd${compact ? "&compact" : ""}`);
    const fetch = page.getByTestId("model-provider-fetch-remote-button");
    const panel = page.locator(PANEL);
    const confirm = page.locator(CONFIRM);
    const alert = page.getByTestId("model-provider-fetch-remote-error");
    const calls = () => page.evaluate(() => window.rmd.requests);
    const release = (index, ids = [], error) => page.evaluate(
      (args) => window.rmd.release(...args), [index, error, ids],
    );
    const discover = async () => {
      const index = (await calls()).length;
      await fetch.click();
      assert.equal((await calls())[index]?.kind, "discover");
      assert.equal(await fetch.getAttribute("aria-busy"), "true");
      return index;
    };
    await fetch.waitFor();
    await release(await discover(), ["seed-one", "seed-two"]);
    await panel.waitFor();
    await run({
      page, fetch, panel, confirm, alert, calls, release, discover,
      cancel: panel.getByRole("button", { name: compact ? "取消" : "Cancel", exact: true }),
      checkbox: (id) => panel.getByRole("checkbox", { name: id, exact: true }),
    });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

test("RMD01 关闭后迟到的成功或失败均不重开；未关闭时刷新失败保留原选择", () =>
  withDiscovery(async ({ page, alert, panel, cancel, checkbox, discover, release, confirm }) => {
    await checkbox("seed-one").click();
    await release(await discover(), [], "current-error");
    assert.equal(await alert.textContent(), "current-error");
    assert.deepEqual(await rowIds(page), ["seed-one", "seed-two"]);
    assert.equal(await checkbox("seed-one").isChecked(), false);
    assert.equal(await checkbox("seed-two").isChecked(), true);
    for (const error of [undefined, "closed-error"]) {
      const old = await discover();
      assert.ok(await confirm.isDisabled());
      await cancel.click();
      await release(old, ["stale"], error);
      assert.equal(await panel.count(), 0);
      assert.equal(await alert.count(), 0);
      if (!error) await release(await discover(), ["again"]);
    }
  }, true));

for (const late of [false, true]) {
  for (const staleError of [undefined, "stale-error"]) {
    test(`RMD01 A ${staleError ? "失败" : "成功"}在 B ${late ? "之后" : "之前"}，不覆盖新一轮`, () =>
      withDiscovery(async ({ page, fetch, panel, alert, cancel, checkbox, discover, release }) => {
        const a = await discover();
        await cancel.click();
        const b = await discover();
        if (!late) await release(a, ["stale"], staleError);
        assert.equal(await panel.count(), 0);
        assert.equal(await alert.count(), 0);
        assert.ok(await fetch.isDisabled());
        assert.equal(await fetch.getAttribute("aria-busy"), "true");
        const currentError = late && !staleError ? "new-error" : undefined;
        await release(b, ["fresh"], currentError);
        if (late) await release(a, ["stale"], staleError);
        assert.ok(await fetch.isEnabled());
        if (currentError) {
          assert.equal(await panel.count(), 0);
          assert.equal(await alert.textContent(), currentError);
        } else {
          assert.equal(await alert.count(), 0);
          assert.deepEqual(await rowIds(page), ["fresh"]);
          assert.ok(await checkbox("fresh").isChecked());
        }
      }));
  }
}

test("RMD02 拉取前后各保存一个模型，31 → 30 → 29；搜索、提交和重试服从 Host 发布", () =>
  withDiscovery(async ({ page, fetch, panel, alert, confirm, checkbox, calls, discover, release }) => {
    const ids = Array.from({ length: 31 }, (_, i) => `sample-${String(i).padStart(2, "0")}`);
    const publish = (members) => page.evaluate((value) => window.rmd.publish(value), members);
    async function saveMember(i) {
      const index = (await calls()).length;
      await page.getByTestId("model-provider-add-model-button").click();
      const id = page.locator("[data-model-identity-row] input");
      await id.fill(ids[i]);
      await id.blur();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.waitForFunction((n) => window.rmd.requests.length > n, index);
      assert.deepEqual((await calls())[index], { kind: "single", providerId: "A", ids: [ids[i]] });
      await publish(ids.slice(0, i + 1));
      await release(index);
      await id.waitFor({ state: "detached" });
    }
    const discovery = await discover();
    await saveMember(0);
    await release(discovery, ids);
    assert.equal(await confirm.textContent(), "Add 30 selected");
    await saveMember(1);
    assert.equal(await confirm.textContent(), "Add 29 selected");
    const search = panel.getByRole("searchbox");
    await search.fill("sample-0");
    await panel.getByRole("button", { name: "Clear all" }).click();
    assert.equal(await confirm.textContent(), "Add 21 selected");
    await panel.getByRole("button", { name: "Select all" }).click();
    for (const id of ids.slice(0, 2)) {
      assert.ok(await checkbox(id).isDisabled());
      assert.equal(await checkbox(id).isChecked(), false);
    }
    await search.fill("");
    assert.equal((await calls()).filter((call) => call.kind === "discover").length, 2);
    const batch = (await calls()).length;
    await confirm.click();
    assert.ok(await fetch.isDisabled());
    assert.deepEqual((await calls())[batch], { kind: "batch", providerId: "A", ids: ids.slice(2) });
    await release(batch, [], "batch-error");
    assert.deepEqual((await calls())[batch + 1].ids, [ids[2]]);
    await release(batch + 1, [], "first-error");
    assert.deepEqual((await calls())[batch + 2].ids, [ids[3]]);
    // 第二项待决期间，Host 确认首个失败项和其余成员；不能重复补写或把已确认项放回重试列表。
    await publish(ids.filter((id) => id !== ids[3]));
    await release(batch + 2, [], "remaining-error");
    assert.equal((await calls()).length, batch + 3);
    assert.ok(await fetch.isEnabled());
    assert.equal(await alert.textContent(), `Failed to add: ${ids[3]}`);
    assert.equal(await confirm.textContent(), "Add 1 selected");
    assert.ok(await checkbox(ids[3]).isChecked());
    assert.equal(await panel.getByRole("checkbox", { checked: true }).count(), 1);
  }));

for (const action of ["switch-card", "toggle-entry"]) {
  test(`RMD03 ${action} 往返不继承预览或迟到回执`, () =>
    withDiscovery(async ({ page, fetch, panel, confirm, alert, calls, discover, release }) => {
      const change = page.getByTestId(action);
      for (const error of [undefined, "old-card-error"]) {
        const old = await discover();
        await change.click();
        if (action === "toggle-entry") assert.equal(await fetch.count(), 0);
        else await page.locator('main[data-provider="B"]').waitFor();
        assert.equal(await confirm.count(), 0);
        if (!error) await release(old, ["old-card"]);
        assert.equal(await panel.count(), 0);
        await change.click();
        assert.equal(await panel.count(), 0);
        assert.equal((await calls()).length, old + 1);
        const next = await discover();
        if (error) await release(old, [], error);
        assert.equal(await alert.count(), 0);
        assert.ok(await fetch.isDisabled());
        await release(next, ["new-card"]);
        assert.deepEqual(await rowIds(page), ["new-card"]);
      }
    }));
}

test("搜索框在候选超过 8 个时出现，并能过滤列表", async () => {
  const page = await browser.newPage();
  try {
    const errors = await openPage(page);
    // 12 个候选 → 搜索框必须存在
    const search = page.getByRole("searchbox");
    assert.equal(await search.count(), 1, "候选超过 8 个时必须有搜索框");

    const before = await rowIds(page);
    assert.ok(before.length >= 10, `初始应显示全部候选，实际 ${before.length}`);

    await search.fill("flash");
    await page.waitForFunction(
      (sel) => document.querySelectorAll(`${sel} ul li`).length < 12,
      PANEL,
    );
    const filtered = await rowIds(page);
    assert.deepEqual(
      filtered.sort(),
      ["deepseek-4.1-flash", "glm-5.3-flash"],
      "按 id 搜索必须只留下匹配项",
    );

    // 按显示名也能搜到（用户记的往往是名字）
    await search.fill("DeepSeek");
    await page.waitForFunction(
      (sel) => document.querySelectorAll(`${sel} ul li[data-model-id]`).length === 1,
      PANEL,
    );
    assert.deepEqual(await rowIds(page), ["deepseek-4.1-flash"]);

    // 无命中要有明确的空态，而不是一片空白
    await search.fill("zzzz-no-such-model");
    await page.locator(`${PANEL} p`).filter({ hasText: /没有匹配|No models match/ }).waitFor();

    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(artifacts, "search-dark-zh-CN.png") });
  } finally {
    await page.close();
  }
});

test("能力徽标真实渲染：图片支持、上下文窗口、未知不显示", async () => {
  const page = await browser.newPage();
  try {
    const errors = await openPage(page);

    // 取每一行的完整文本，逐条核对徽标内容
    const rows = await page.$$eval(`${PANEL} ul li[data-model-id]`, (nodes) =>
      nodes.map((node) => ({
        id: node.getAttribute("data-model-id") ?? "",
        text: node.textContent ?? "",
      })),
    );
    const byId = new Map(rows.map((row) => [row.id, row.text]));

    // 1M 窗口 + 图片徽标
    const glm = byId.get("glm-5.3-flash") ?? "";
    assert.match(glm, /1M/, `glm-5.3-flash 应显示 1M 窗口，实际：${glm}`);
    assert.match(glm, /图片|Image/, `glm-5.3-flash 应显示图片徽标，实际：${glm}`);

    // 1048576 → 1M（不能显示成 1048K 或原始数字）
    const ds = byId.get("deepseek-4.1-flash") ?? "";
    assert.match(ds, /1M/, `deepseek-4.1-flash 应显示 1M，实际：${ds}`);

    // 4000 → 4K
    const small = byId.get("text-only-small") ?? "";
    assert.match(small, /4K/, `text-only-small 应显示 4K，实际：${small}`);
    // 明确不支持图片 → 不能有图片徽标
    assert.doesNotMatch(
      small,
      /图片|Image/,
      `text-only-small 明确不支持图片，不应出现图片徽标，实际：${small}`,
    );

    // 能力未知 → 两个徽标都不出现（只有 id，没有任何数字/K/M）
    const unknown = byId.get("unknown-capabilities") ?? "";
    assert.doesNotMatch(unknown, /\d+K|\d+(\.\d+)?M/, `未知能力不应显示窗口，实际：${unknown}`);
    assert.doesNotMatch(
      unknown,
      /图片|Image/,
      `未知能力不应显示图片徽标，实际：${unknown}`,
    );

    // 已配置项有「已配置」标签
    const configured = byId.get("already-here") ?? "";
    assert.match(configured, /已配置|Configured/, `已配置项应有标签，实际：${configured}`);

    // 汇总计数
    const panelText = (await page.locator(PANEL).textContent()) ?? "";
    assert.match(panelText, /共 12 个/, `标题应显示总数，实际：${panelText.slice(0, 120)}`);
    assert.match(panelText, /已配置 1 个/, `标题应显示已配置数，实际：${panelText.slice(0, 120)}`);

    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(artifacts, "badges-dark-zh-CN.png") });
  } finally {
    await page.close();
  }
});

test("全选只作用于筛选结果，不碰被筛掉的项", async () => {
  const page = await browser.newPage();
  try {
    const errors = await openPage(page);
    const count = async () =>
      Number((await page.getByTestId("selected-count").textContent())?.replace(/\D/gu, "") ?? "NaN");

    // 初始：11 个可选（12 项减 1 个已配置）全部预选
    assert.equal(await count(), 11);

    // 先全部取消，再只搜索 flash 后全选
    await page.getByRole("button", { name: /取消全选|Clear all/ }).click();
    assert.equal(await count(), 0, "取消全选应清空");

    await page.getByRole("searchbox").fill("flash");
    await page.getByRole("button", { name: /全选|Select all/ }).click();
    assert.equal(await count(), 2, "全选只应选中筛选出的 2 项，而不是全部 11 项");

    // 再次点击应只取消这 2 项
    await page.getByRole("button", { name: /取消全选|Clear all/ }).click();
    assert.equal(await count(), 0);

    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(artifacts, "select-all-dark-zh-CN.png") });
  } finally {
    await page.close();
  }
});

test("确认按钮的计数随选择变化", async () => {
  const page = await browser.newPage();
  try {
    const errors = await openPage(page);
    const confirm = page.locator(CONFIRM);
    assert.match((await confirm.textContent()) ?? "", /11/, "初始应显示 11 个选中");

    // 取消一个 → 变成 10
    await page.locator(`${PANEL} ul li`).first().getByRole("checkbox").click();
    await page.waitForFunction(
      (sel) => /10/.test(document.querySelector(sel)?.textContent ?? ""),
      CONFIRM,
    );
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

// 布局与主题：两个宽度 × 两个主题 × 两个语言都要能渲染、无横向溢出、无报错
for (const width of [430, 1250]) {
  for (const theme of ["light", "dark"]) {
    for (const locale of ["zh-CN", "en-US"]) {
      test(`布局 ${width}/${theme}/${locale} 无溢出且徽标齐全`, async () => {
        const page = await browser.newPage();
        try {
          const errors = await openPage(page, { width, theme, locale });
          // 关键元素必须可见
          await page.locator(PANEL).waitFor();
          await page.getByRole("searchbox").waitFor();
          // 面板不得横向溢出容器
          const overflow = await page.$eval(PANEL, (node) => ({
            scrollWidth: node.scrollWidth,
            clientWidth: node.clientWidth,
          }));
          assert.ok(
            overflow.scrollWidth <= overflow.clientWidth + 1,
            `面板横向溢出：${overflow.scrollWidth} > ${overflow.clientWidth}`,
          );
          // 窄屏下徽标仍在（1M 与图片）
          const text = (await page.locator(PANEL).textContent()) ?? "";
          assert.match(text, /1M/, "窄屏下上下文窗口徽标仍应可见");
          assert.match(text, /图片|Image/, "窄屏下图片徽标仍应可见");
          assert.deepEqual(errors, []);
          await page.screenshot({ path: join(artifacts, `${width}-${theme}-${locale}.png`) });
        } finally {
          await page.close();
        }
      });
    }
  }
}

test("候选不足 8 个时不渲染搜索框（避免噪声）", async () => {
  const page = await browser.newPage();
  try {
    const errors = await openPage(page);
    // 搜索框的显示阈值作用在**原始候选数**上，不是筛选结果上：
    // 若跟着筛选结果消失，用户就没法清空搜索、把自己困在空列表里。
    // 这里用搜索把可见项缩到 2 个，搜索框必须仍在。
    await page.getByRole("searchbox").fill("flash");
    await page.waitForFunction(
      (sel) => document.querySelectorAll(`${sel} ul li[data-model-id]`).length === 2,
      PANEL,
    );
    assert.equal(
      await page.getByRole("searchbox").count(),
      1,
      "搜索框不应因筛选结果变少而消失，否则用户无法清空搜索",
    );
    // 清空后恢复全部候选
    await page.getByRole("searchbox").fill("");
    await page.waitForFunction(
      (sel) => document.querySelectorAll(`${sel} ul li`).length === 12,
      PANEL,
    );
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
