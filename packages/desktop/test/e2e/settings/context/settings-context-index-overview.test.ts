import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import {
  TID_SETTINGS_INDEX_DELETE_CONFIRM,
  TID_SETTINGS_INDEX_DELETE_DIALOG,
  TID_SETTINGS_INDEX_DELETE_WORD,
  TID_SETTINGS_INDEX_ROW,
  TID_SETTINGS_INDEX_ROW_DELETE,
  TID_SETTINGS_INDEX_ROW_DISABLE,
  TID_SETTINGS_INDEX_ROW_ENABLE,
  TID_SETTINGS_INDEX_SUMMARY,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  getE2EAppDataPaths,
  pinE2ELocale,
  readSettings,
  seedSettings,
  setInputValueByTestIdDom,
} from "#e2e/helpers/desktop-app";
import { restartIntoWorkspace } from "#e2e/helpers/model-provider-restart";
import { sel } from "#e2e/helpers/selectors";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

/**
 * 全局索引管理页（docs/specs/code-index-v3.md §2 / M4 门禁）。
 *
 * 覆盖：
 * - 多工作区一览（tab + recentProjects 合并去重）；
 * - 索引默认关闭：打开页面只显示「未启用」，并观察到一个空闲轮询仍没有任何索引目录；
 * - 行内启用 → 行状态 building/ready 且真实落库（唯一允许建库的用户动作）；
 * - 关闭索引 → 行回「未启用」但磁盘索引库保留；再次启用复用同一份库；
 * - 删除索引的二次确认（确认词）→ 行回 idle 且目录被移除；
 * - 索引根切换（Node 侧服务）：同根幂等，无法跨进程切换时拒绝并保留旧根、开关与库。
 */

const paths = getE2EAppDataPaths();
/** Host 与 CLI 共享的索引根：{HOME}/.zcode/v2/context-index。 */
const INDEX_ROOT = join(paths.homeDir, ".zcode", "v2", "context-index");
/** 第二个工作区只作为 recentProjects 出现，用来验证「多工作区一览」不需要打开它。 */
const SECOND_WORKSPACE = join(paths.homeDir, "ZCodeIndexSecondProject");
/** 并发清盘/重新授权使用独立根，避免干扰管理页当前 Host 的工作区。 */
const RACE_INDEX_ROOT = join(paths.homeDir, ".zcode", "v2", "context-index-race");
const RACE_WORKSPACE = join(paths.homeDir, "ZCodeIndexDeleteReenableRace");
const ROW_SELECTOR = `[data-testid="${TID_SETTINGS_INDEX_ROW}"]`;
const INDEX_IDLE_POLL_MS = 20_000;
const EMBEDDING_DIMENSIONS = 3;
const EMBEDDING_MODEL = "e2e-context-embedding";

let embeddingServer: Server | null = null;
let embeddingEndpoint: string | null = null;
let releaseHeldEmbeddingRequest: (() => void) | null = null;

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.once("error", reject);
  });
}

/**
 * 让向量队列在首个请求处停住，给管理页一个真实的「代码已完成、补算仍在跑」窗口。
 * 这只模拟 OpenAI-compatible embeddings 数据面，不改 provider fixture 或产品状态。
 */
async function startEmbeddingServer(): Promise<string> {
  let holdFirstRequest = true;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/embeddings") {
      response.writeHead(404).end();
      return;
    }
    let payload: { input?: unknown };
    try {
      payload = JSON.parse(await readRequestBody(request)) as { input?: unknown };
    } catch (cause) {
      response.writeHead(400).end(String(cause));
      return;
    }
    if (holdFirstRequest) {
      holdFirstRequest = false;
      await new Promise<void>((resolve) => {
        releaseHeldEmbeddingRequest = resolve;
      });
      releaseHeldEmbeddingRequest = null;
    }
    const count = Array.isArray(payload.input) ? payload.input.length : 0;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      data: Array.from({ length: count }, (_, index) => ({
        index,
        embedding: [1, 0, 0],
      })),
    }));
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (cause: Error) => {
      server.off("error", onError);
      reject(cause);
    };
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("向量 E2E mock 没有取得监听地址");
  }
  embeddingServer = server;
  embeddingEndpoint = `http://127.0.0.1:${address.port}`;
  return embeddingEndpoint;
}

async function stopEmbeddingServer(): Promise<void> {
  releaseHeldEmbeddingRequest?.();
  releaseHeldEmbeddingRequest = null;
  const server = embeddingServer;
  embeddingServer = null;
  embeddingEndpoint = null;
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((cause) => (cause ? reject(cause) : resolve()));
  });
}

async function installIndexIdlePollProbe(): Promise<void> {
  await browser.execute((expectedIntervalMs: number) => {
    type NativeSetTimeout = (
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => number;
    const rendererWindow = window as typeof window & {
      __zcodeIndexOverviewPollProbe?: {
        fired: number;
        originalSetTimeout: NativeSetTimeout;
        timers: number[];
      };
    };
    if (rendererWindow.__zcodeIndexOverviewPollProbe) return;

    const originalSetTimeout = window.setTimeout.bind(window) as NativeSetTimeout;
    const probe = {
      fired: 0,
      originalSetTimeout,
      timers: [] as number[],
    };
    rendererWindow.__zcodeIndexOverviewPollProbe = probe;
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout !== expectedIntervalMs || typeof handler !== "function") {
        return originalSetTimeout(handler, timeout, ...args);
      }
      const callback = handler as (...callbackArgs: unknown[]) => void;
      const timer = originalSetTimeout(
        (...callbackArgs: unknown[]) => {
          probe.fired += 1;
          callback(...callbackArgs);
        },
        timeout,
        ...args,
      );
      probe.timers.push(timer);
      return timer;
    }) as typeof window.setTimeout;
  }, INDEX_IDLE_POLL_MS);
}

function readIndexIdlePollCount(): Promise<number> {
  return browser.execute(() => {
    const probe = (window as typeof window & {
      __zcodeIndexOverviewPollProbe?: { fired: number };
    }).__zcodeIndexOverviewPollProbe;
    return probe?.fired ?? 0;
  }) as Promise<number>;
}

async function restoreIndexIdlePollProbe(): Promise<void> {
  await browser.execute(() => {
    const rendererWindow = window as typeof window & {
      __zcodeIndexOverviewPollProbe?: {
        originalSetTimeout: (
          handler: TimerHandler,
          timeout?: number,
          ...args: unknown[]
        ) => number;
        timers: number[];
      };
    };
    const probe = rendererWindow.__zcodeIndexOverviewPollProbe;
    if (!probe) return;
    for (const timer of probe.timers) window.clearTimeout(timer);
    window.setTimeout = probe.originalSetTimeout as typeof window.setTimeout;
    delete rendererWindow.__zcodeIndexOverviewPollProbe;
  });
}

function normalizePath(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/[\\/]+$/u, "").toLowerCase();
}

interface RowSnapshot {
  enabled: string | null;
  state: string | null;
  ready: string | null;
  pending: string | null;
  hasFailedBadge: boolean;
  fileCount: string | null;
  vectorBackfillText: string | null;
  hasProgressPercent: boolean;
}

interface IndexSettingsSnapshot {
  version: number;
  workspaces: Record<string, { enabled: boolean }>;
}

async function readIndexSettingsAt(indexRoot: string): Promise<IndexSettingsSnapshot | null> {
  try {
    return JSON.parse(
      await readFile(join(indexRoot, "index-settings.json"), "utf8"),
    ) as IndexSettingsSnapshot;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

async function readIndexSettings(): Promise<IndexSettingsSnapshot | null> {
  return readIndexSettingsAt(INDEX_ROOT);
}

/** 行内状态全部来自 DOM 投影（data-* + 指标文本），不额外调服务读状态。 */
function readRow(workspacePath: string): Promise<RowSnapshot | null> {
  return browser.execute(
    (targetPath, rowSelector) => {
      const normalize = (value: string | null | undefined) =>
        (value ?? "").trim().replace(/[\\/]+$/u, "").toLowerCase();
      const row = [...document.querySelectorAll<HTMLElement>(rowSelector)].find(
        (element) => normalize(element.dataset.workspacePath) === normalize(targetPath),
      );
      if (!row) return null;
      const files = row.querySelector<HTMLElement>('[data-metric="files"]');
      const fileValue = files?.dataset.value ?? null;
      const vectorBackfillText = [...row.querySelectorAll<HTMLElement>("span")]
        .map((element) => element.textContent?.trim() ?? "")
        .find((text) => text === "Updating vectors and summaries") ?? null;
      return {
        enabled: row.dataset.indexEnabled ?? null,
        state: row.dataset.indexState ?? null,
        ready: row.dataset.ready ?? null,
        pending: row.dataset.pending ?? null,
        hasFailedBadge: Boolean(row.querySelector('[data-badge="failed"]')),
        fileCount: fileValue,
        vectorBackfillText,
        hasProgressPercent: /\b\d+%\b/u.test(row.textContent ?? ""),
      };
    },
    workspacePath,
    ROW_SELECTOR,
  ) as Promise<RowSnapshot | null>;
}

function clickRowAction(workspacePath: string, actionTestId: string): Promise<boolean> {
  return browser.execute(
    (targetPath, rowSelector, actionId) => {
      const normalize = (value: string | null | undefined) =>
        (value ?? "").trim().replace(/[\\/]+$/u, "").toLowerCase();
      const row = [...document.querySelectorAll<HTMLElement>(rowSelector)].find(
        (element) => normalize(element.dataset.workspacePath) === normalize(targetPath),
      );
      const action = row?.querySelector<HTMLButtonElement>(`[data-testid="${actionId}"]`);
      if (!action || action.disabled) return false;
      action.click();
      return true;
    },
    workspacePath,
    ROW_SELECTOR,
    actionTestId,
  ) as Promise<boolean>;
}

function readSummary(): Promise<{
  workspaceCount: string | null;
  enabledCount: string | null;
  disabledCount: string | null;
  buildingCount: string | null;
  failedCount: string | null;
  totalBytes: string | null;
}> {
  return browser.execute(
    (summarySelector) => {
      const element = document.querySelector<HTMLElement>(summarySelector);
      return {
        workspaceCount: element?.dataset.workspaceCount ?? null,
        enabledCount: element?.dataset.enabledCount ?? null,
        disabledCount: element?.dataset.disabledCount ?? null,
        buildingCount: element?.dataset.buildingCount ?? null,
        failedCount: element?.dataset.failedCount ?? null,
        totalBytes: element?.dataset.totalBytes ?? null,
      };
    },
    sel(TID_SETTINGS_INDEX_SUMMARY),
  ) as Promise<{
    workspaceCount: string | null;
    enabledCount: string | null;
    disabledCount: string | null;
    buildingCount: string | null;
    failedCount: string | null;
    totalBytes: string | null;
  }>;
}

/** 磁盘事实：索引根下有多少份工作区索引目录（每份一个 hash 目录）。 */
async function listIndexWorkspaceDirs(): Promise<string[]> {
  try {
    const entries = await readdir(INDEX_ROOT, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  }
}

async function openIndexManagementPage() {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15000 });
  await $(sel(TID_SETTINGS_PAGE)).waitForDisplayed({ timeout: 15000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "contextEngine"), { timeout: 15000 });
  await $(sel(TID_SETTINGS_INDEX_SUMMARY)).waitForDisplayed({ timeout: 15000 });
}

async function waitForWorkspaceIndexReady(timeout = 150000): Promise<RowSnapshot> {
  await browser.waitUntil(
    async () => (await readRow(paths.workspace))?.ready === "true",
    { timeout, timeoutMsg: "工作区索引没有收敛到 ready" },
  );
  const row = await readRow(paths.workspace);
  expect(row).not.toBeNull();
  expect(row?.enabled).toBe("true");
  expect(row?.state).not.toBe("building");
  expect(row?.pending).toBe("");
  expect(Number((row?.fileCount ?? "0").replace(/[^0-9]/gu, ""))).toBeGreaterThan(0);
  return row as RowSnapshot;
}

async function ensureWorkspaceIndexReady(): Promise<RowSnapshot> {
  const row = await readRow(paths.workspace);
  const dirs = await listIndexWorkspaceDirs();
  if (row?.ready !== "true" || dirs.length === 0) {
    if (row?.enabled === "true") {
      expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_DISABLE)).toBe(true);
      await browser.waitUntil(
        async () => (await readRow(paths.workspace))?.enabled === "false",
        { timeout: 30_000, timeoutMsg: "清理残留索引开关没有收敛到关闭态" },
      );
    }
    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_ENABLE)).toBe(true);
    return waitForWorkspaceIndexReady();
  }
  return waitForWorkspaceIndexReady(30_000);
}

describe("全局索引管理页（v3 单一管理入口）", () => {
  before(async () => {
    embeddingEndpoint = await startEmbeddingServer();
    await prepareV4ConversationE2E({ skipProvider: true });
    // 从「完全没有索引」的干净状态开始，才能证明打开页面本身不会建库。
    await rm(INDEX_ROOT, { recursive: true, force: true });
    await mkdir(SECOND_WORKSPACE, { recursive: true });
    await writeFile(
      join(SECOND_WORKSPACE, "index.ts"),
      "export const secondWorkspaceFixture = 1;\n",
      "utf-8",
    );
    // recentProjects 只在进程退出、无并发写者时播种；旧 Host 会覆盖运行期直写。
    await restartIntoWorkspace({
      afterElectronProcessExit: async () => {
        const current = await readSettings();
        const recent = Array.isArray(current.recentProjects) ? current.recentProjects : [];
        await seedSettings({
          recentProjects: [
            paths.workspace,
            SECOND_WORKSPACE,
            ...recent.filter(
              (item) => normalizePath(item) !== normalizePath(SECOND_WORKSPACE),
            ),
          ],
          contextEmbedding: {
            enabled: true,
            provider: "openai-compatible",
            baseUrl: embeddingEndpoint!,
            model: EMBEDDING_MODEL,
            dimensions: EMBEDDING_DIMENSIONS,
            contextualSummaries: false,
            updatedAt: Date.now(),
          },
        });
      },
    });
    await pinE2ELocale("en-US");
    // 空闲轮询为 20s；用回调探针等待真实轮询，不用固定 pause 猜时序。
    await installIndexIdlePollProbe();
    await openIndexManagementPage();
  });

  after(async () => {
    await restoreIndexIdlePollProbe();
    await browser.electron.restoreAllMocks();
    await rm(SECOND_WORKSPACE, { recursive: true, force: true }).catch(() => undefined);
    await rm(INDEX_ROOT, { recursive: true, force: true });
    await clearAppData();
    await stopEmbeddingServer();
  });

  it("CIV3-01：多工作区一览，全部默认未启用，且仅打开页面不会启动任何索引", async () => {
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          (rowSelector) => document.querySelectorAll(rowSelector).length,
          ROW_SELECTOR,
        )) >= 2,
      { timeout: 20000, timeoutMsg: "管理页没有列出至少两个工作区" },
    );

    const listed = (await browser.execute((rowSelector) =>
      [...document.querySelectorAll<HTMLElement>(rowSelector)].map(
        (element) => element.dataset.workspacePath ?? "",
      ),
    ROW_SELECTOR)) as string[];
    const normalized = listed.map(normalizePath);
    expect(normalized).toEqual(
      expect.arrayContaining([normalizePath(paths.workspace), normalizePath(SECOND_WORKSPACE)]),
    );

    // 关键门禁：读状态只走 listIndexStatuses；默认关闭时所有行必须是「未启用」且无计数。
    // 汇总计数只统计已读到的行，所以先等它收敛再断言（避免和首轮 RPC 抢跑）。
    await browser.waitUntil(
      async () => (await readSummary()).disabledCount === String(listed.length),
      { timeout: 20000, timeoutMsg: "汇总没有收敛为全部未启用" },
    );
    const summary = await readSummary();
    expect(summary.workspaceCount).toBe(String(listed.length));
    expect(summary.enabledCount).toBe("0");
    expect(summary.disabledCount).toBe(String(listed.length));
    expect(summary.buildingCount).toBe("0");
    expect(summary.totalBytes).toBe("0");
    for (const workspacePath of [paths.workspace, SECOND_WORKSPACE]) {
      const row = await readRow(workspacePath);
      expect(row?.enabled).toBe("false");
      expect(row?.state).toBe("disabled");
      expect(row?.ready).toBe("false");
      expect(row?.pending).toBe("");
    }

    expect(await listIndexWorkspaceDirs()).toEqual([]);
    expect(await readIndexSettings()).toBeNull();

    // 默认关闭时汇总没有 building 行，useIndexOverview 使用 20s 空闲轮询；必须观察到真实回调，
    // 不能用几秒钟的固定等待假定轮询已经发生。
    const pollCountBefore = await readIndexIdlePollCount();
    await browser.waitUntil(
      async () =>
        (await readIndexIdlePollCount()) > pollCountBefore &&
        (await listIndexWorkspaceDirs()).length === 0,
      {
        timeout: INDEX_IDLE_POLL_MS + 10_000,
        timeoutMsg: "默认关闭状态没有观察到空闲轮询，或轮询期间创建了索引目录",
      },
    );
    expect(await listIndexWorkspaceDirs()).toEqual([]);
    expect((await readSummary()).totalBytes).toBe("0");
  });

  it("CIV3-02：行内启用是唯一建库入口，构建完成后统计与占用落库", async function () {
    this.timeout(180000);
    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_ENABLE)).toBe(true);
    const row = await waitForWorkspaceIndexReady();

    const settings = await readIndexSettings();
    expect(settings?.version).toBe(1);
    expect(Object.values(settings?.workspaces ?? {})).toEqual([
      expect.objectContaining({ enabled: true }),
    ]);

    // 只有被启用的工作区落库，另一个工作区仍然没有任何索引目录。
    const dirs = await listIndexWorkspaceDirs();
    expect(dirs.length).toBe(1);
    await browser.waitUntil(async () => Number((await readSummary()).totalBytes) > 0, {
      timeout: 20000,
      timeoutMsg: "汇总占用没有反映新索引",
    });
    expect((await readSummary()).enabledCount).toBe("1");
    // 代码完成代与向量/摘要补算是两条状态：补算期间行仍 ready/idle，汇总的建库数不能回升。
    await browser.waitUntil(
      async () => {
        const current = await readRow(paths.workspace);
        const summary = await readSummary();
        return (
          current?.ready === "true" &&
          current.state === "idle" &&
          current.vectorBackfillText === "Updating vectors and summaries" &&
          !current.hasProgressPercent &&
          summary.buildingCount === "0"
        );
      },
      {
        timeout: 30000,
        timeoutMsg: "代码索引已完成，但没有观察到独立的向量/摘要补算状态",
      },
    );
    const backfilling = await readRow(paths.workspace);
    expect(backfilling?.ready).toBe("true");
    expect(backfilling?.state).toBe("idle");
    expect(backfilling?.vectorBackfillText).toBe("Updating vectors and summaries");
    expect(backfilling?.hasProgressPercent).toBe(false);
    expect((await readSummary()).buildingCount).toBe("0");
    expect(releaseHeldEmbeddingRequest).not.toBeNull();
    releaseHeldEmbeddingRequest?.();
    releaseHeldEmbeddingRequest = null;
    await browser.waitUntil(
      async () => (await readRow(paths.workspace))?.vectorBackfillText === null,
      { timeout: 30000, timeoutMsg: "向量/摘要补算释放后没有收敛" },
    );
    // 第二行仍默认关闭：启用是逐工作区的动作。
    expect((await readRow(SECOND_WORKSPACE))?.enabled).toBe("false");
    expect(row.fileCount).not.toBe("0");
  });

  it("CIV3-03：关闭索引保留磁盘索引库，再次启用继续可用", async function () {
    this.timeout(180000);
    await ensureWorkspaceIndexReady();
    const dirsBeforeDisable = await listIndexWorkspaceDirs();
    expect(dirsBeforeDisable).toHaveLength(1);

    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_DISABLE)).toBe(true);
    await browser.waitUntil(
      async () => {
        const row = await readRow(paths.workspace);
        return row?.enabled === "false" && row?.state === "disabled" && row?.pending === "";
      },
      { timeout: 30000, timeoutMsg: "关闭索引后行没有收敛到未启用" },
    );
    const disabledRow = await readRow(paths.workspace);
    expect(disabledRow?.enabled).toBe("false");
    expect(disabledRow?.state).toBe("disabled");
    const disabledSettings = await readIndexSettings();
    expect(Object.values(disabledSettings?.workspaces ?? {})).toEqual([
      expect.objectContaining({ enabled: false }),
    ]);
    // 「关闭」不是「删除」：以工作区目录集合为磁盘事实，不能把 index-settings.json 算成索引库。
    await browser.waitUntil(
      async () => JSON.stringify(await listIndexWorkspaceDirs()) === JSON.stringify(dirsBeforeDisable),
      { timeout: 10000, timeoutMsg: "关闭索引意外移除了磁盘索引库" },
    );

    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_ENABLE)).toBe(true);
    await waitForWorkspaceIndexReady();
    const reenabledSettings = await readIndexSettings();
    expect(Object.values(reenabledSettings?.workspaces ?? {})).toEqual([
      expect.objectContaining({ enabled: true }),
    ]);
    expect(await listIndexWorkspaceDirs()).toEqual(dirsBeforeDisable);
  });

  it("CIV3-04：同根请求幂等，无法跨进程切根时保持旧库与开关不变", async function () {
    this.timeout(120000);
    await ensureWorkspaceIndexReady();
    const migratedRoot = join(paths.homeDir, ".zcode-index-migrated");
    await rm(migratedRoot, { recursive: true, force: true });
    const previousRootEnv = process.env.ZCODE_CONTEXT_INDEX_ROOT;
    process.env.ZCODE_CONTEXT_INDEX_ROOT = INDEX_ROOT;
    try {
      const { createContextService } = await import("@zcode/services/node");
      const service = createContextService();
      try {
        if (!service.getIndexRootInfo || !service.migrateIndexRoot || !service.listIndexStatuses) {
          throw new Error("当前 Host 缺少索引根管理或只读状态接口");
        }
        const before = await service.getIndexRootInfo();
        expect(before.root).toBe(INDEX_ROOT);
        expect(before.workspaceCount).toBeGreaterThanOrEqual(1);
        const settings = await readIndexSettings();
        const dirs = await listIndexWorkspaceDirs();
        expect((await service.migrateIndexRoot(INDEX_ROOT)).root).toBe(before.root);

        // 不能证明驻留进程会同步切根时，明确拒绝是当前契约；拒绝不能只检查报错文案。
        let rejection: unknown;
        try {
          await service.migrateIndexRoot(migratedRoot);
        } catch (error) {
          rejection = error;
        }
        expect(rejection).toBeInstanceOf(Error);
        expect(String(rejection)).toContain("migration is unavailable");
        expect((await service.getIndexRootInfo()).root).toBe(before.root);
        expect(await readIndexSettings()).toEqual(settings);
        expect(await listIndexWorkspaceDirs()).toEqual(dirs);
        expect(await readdir(paths.homeDir)).not.toContain(".zcode-index-migrated");
        const [cold] = await service.listIndexStatuses([paths.workspace], { startIndexing: false });
        expect(cold?.indexEnabled).toBe(true);
        expect(cold?.ready).toBe(false);
        expect(cold?.indexing).toBe(false);
        await waitForWorkspaceIndexReady();
      } finally {
        await service.dispose();
      }
    } finally {
      if (previousRootEnv === undefined) delete process.env.ZCODE_CONTEXT_INDEX_ROOT;
      else process.env.ZCODE_CONTEXT_INDEX_ROOT = previousRootEnv;
      await rm(migratedRoot, { recursive: true, force: true });
    }
  });

  it("CIV3-05：删除与重新启用交错时，迟到清盘不得删掉新授权代", async function () {
    this.timeout(180000);
    await rm(RACE_INDEX_ROOT, { recursive: true, force: true });
    await rm(RACE_WORKSPACE, { recursive: true, force: true });
    await mkdir(RACE_WORKSPACE, { recursive: true });
    await writeFile(
      join(RACE_WORKSPACE, "race.ts"),
      "export const deleteReenableRaceMarker = 'keep-new-enable';\n",
      "utf-8",
    );

    const previousRootEnv = process.env.ZCODE_CONTEXT_INDEX_ROOT;
    process.env.ZCODE_CONTEXT_INDEX_ROOT = RACE_INDEX_ROOT;
    const { createContextService } = await import("@zcode/services/node");
    // 监听归还是确定的屏障：撤权后旧删除尚未拿清盘锁，第二条删除还排在同一 Host 队列中。
    const stopping = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let watches = 0;
    let unwatches = 0;
    const deleteService = createContextService({
      fileWatcherService: {
        async watch() { return { id: String(++watches) }; },
        onDynamicChange: () => () => ({ dispose() {} }),
        async unwatch() {
          unwatches += 1;
          stopping.resolve();
          await release.promise;
        },
      },
    });
    const reenableService = createContextService();
    try {
      if (!deleteService.enableIndex || !deleteService.deleteIndex || !reenableService.enableIndex) {
        throw new Error("当前 Host 缺少索引启用或删除接口");
      }
      const initial = await deleteService.enableIndex(RACE_WORKSPACE);
      expect(initial.indexEnabled).toBe(true);
      await browser.waitUntil(
        async () => {
          const status = await deleteService.getStatus(RACE_WORKSPACE);
          return status.ready === true && status.indexing === false && status.watching === true;
        },
        { timeout: 120000, timeoutMsg: "竞态夹具没有先收敛到可删除的 ready 索引" },
      );

      let frames = 0;
      let referenceFrames = 0;
      const listener = () => { frames += 1; };
      const old = deleteService.onDidChangeStatus(listener);
      const current = deleteService.onDidChangeStatus(listener);
      const reference = deleteService.onDidChangeStatus(() => { referenceFrames += 1; });
      await deleteService.enableIndex(RACE_WORKSPACE);
      expect(frames).toBeGreaterThan(0);
      expect(frames).toBe(referenceFrames);
      old.dispose();
      await deleteService.enableIndex(RACE_WORKSPACE);
      expect(frames).toBe(referenceFrames);
      current.dispose();
      reference.dispose();
      const releasedFrames = frames;
      await deleteService.enableIndex(RACE_WORKSPACE);
      expect(frames).toBe(releasedFrames);
      expect(watches).toBe(1);

      const first = deleteService.deleteIndex(RACE_WORKSPACE);
      await Promise.race([stopping.promise, first.then(() => { throw new Error("删除未等监听归还"); })]);
      const queued = deleteService.deleteIndex(RACE_WORKSPACE);
      const deletions = Promise.allSettled([first, queued]);
      const reenabled = await reenableService.enableIndex(RACE_WORKSPACE);
      release.resolve();
      expect(reenabled.indexEnabled).toBe(true);
      const [drainingResult, queuedResult] = await deletions;
      expect(drainingResult.status).toBe("rejected");
      expect(queuedResult.status).toBe("rejected");
      if (drainingResult.status === "rejected") expect(String(drainingResult.reason)).toContain("Cannot forget an enabled index");
      if (queuedResult.status === "rejected") expect(String(queuedResult.reason)).toContain("authorization changed");
      expect(unwatches).toBe(1);

      await browser.waitUntil(
        async () => {
          const status = await reenableService.getStatus(RACE_WORKSPACE);
          return status.indexEnabled === true && status.ready === true && status.indexing === false;
        },
        { timeout: 120000, timeoutMsg: "重新启用后新授权代没有恢复 ready" },
      );
      const finalSettings = await readIndexSettingsAt(RACE_INDEX_ROOT);
      expect(Object.values(finalSettings?.workspaces ?? {})).toEqual([
        expect.objectContaining({ enabled: true }),
      ]);
      const raceEntries = await readdir(RACE_INDEX_ROOT);
      expect(raceEntries.some((entry) => /^[0-9a-f]{16}$/u.test(entry))).toBe(true);
    } finally {
      release.resolve();
      await deleteService.dispose();
      await reenableService.dispose();
      if (previousRootEnv === undefined) delete process.env.ZCODE_CONTEXT_INDEX_ROOT;
      else process.env.ZCODE_CONTEXT_INDEX_ROOT = previousRootEnv;
      await rm(RACE_WORKSPACE, { recursive: true, force: true });
      await rm(RACE_INDEX_ROOT, { recursive: true, force: true });
    }
  });

  it("CIV3-06：删除索引需要输入确认词，删除后行回未启用且目录移除", async function () {
    this.timeout(120000);
    await ensureWorkspaceIndexReady();
    // 最新 UI 允许未启用行直接删除；先关闭而不重建，验证删除不会绕回启用态制造一次无意义的建库。
    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_DISABLE)).toBe(true);
    await browser.waitUntil(
      async () => {
        const row = await readRow(paths.workspace);
        return row?.enabled === "false" && row?.state === "disabled" && row?.pending === "";
      },
      { timeout: 30000, timeoutMsg: "删除前关闭索引没有收敛到未启用" },
    );
    const dirsBeforeDelete = await listIndexWorkspaceDirs();
    expect(dirsBeforeDelete).toHaveLength(1);

    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_DELETE)).toBe(true);
    await $(sel(TID_SETTINGS_INDEX_DELETE_DIALOG)).waitForDisplayed({ timeout: 10000 });

    const confirmButton = $(sel(TID_SETTINGS_INDEX_DELETE_CONFIRM));
    await confirmButton.waitForDisplayed();
    expect(await confirmButton.isEnabled()).toBe(false);

    await setInputValueByTestIdDom(TID_SETTINGS_INDEX_DELETE_WORD, "delete");
    expect(await confirmButton.isEnabled()).toBe(false);
    await setInputValueByTestIdDom(TID_SETTINGS_INDEX_DELETE_WORD, "DELETE");
    await browser.waitUntil(() => confirmButton.isEnabled(), {
      timeout: 10000,
      timeoutMsg: "输入正确确认词后删除按钮仍不可用",
    });
    await clickTestIdByDom(TID_SETTINGS_INDEX_DELETE_CONFIRM);

    await browser.waitUntil(
      async () => {
        const row = await readRow(paths.workspace);
        // 删库会同时摘掉开关条目：终态是「未启用」，不是「已启用但 0 文件」。
        return row?.state === "disabled" && row?.pending === "";
      },
      { timeout: 30000, timeoutMsg: "删除后行没有回到未启用" },
    );
    const deletedRow = await readRow(paths.workspace);
    expect(deletedRow?.ready).toBe("false");
    expect(deletedRow?.enabled).toBe("false");
    expect(deletedRow?.pending).toBe("");
    await browser.waitUntil(async () => (await listIndexWorkspaceDirs()).length === 0, {
      timeout: 30000,
      timeoutMsg: `删除索引后磁盘目录仍在：${JSON.stringify(dirsBeforeDelete)}`,
    });
    expect(await readIndexSettings()).toEqual({ version: 1, workspaces: {} });
    await browser.waitUntil(async () => (await readSummary()).totalBytes === "0", {
      timeout: 20000,
      timeoutMsg: "删除索引后汇总占用仍未归零",
    });
  });

});
