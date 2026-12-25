import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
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
 * - 索引默认关闭：打开页面只显示「未启用」，等待超过一个 3s 轮询周期后磁盘上没有任何索引目录；
 * - 行内启用 → 行状态 building/ready 且真实落库（唯一允许建库的用户动作）；
 * - 关闭索引 → 行回「未启用」但磁盘索引库保留；再次启用复用同一份库；
 * - 删除索引的二次确认（确认词）→ 行回 idle 且目录被移除；
 * - 迁移自愈（Node 侧服务）：迁移到新根后只读列表能直接读到复制过去的索引。
 */

const paths = getE2EAppDataPaths();
/** Host 与 CLI 共享的索引根：{HOME}/.zcode/v2/context-index。 */
const INDEX_ROOT = join(paths.homeDir, ".zcode", "v2", "context-index");
/** 第二个工作区只作为 recentProjects 出现，用来验证「多工作区一览」不需要打开它。 */
const SECOND_WORKSPACE = join(paths.homeDir, "ZCodeIndexSecondProject");
const ROW_SELECTOR = `[data-testid="${TID_SETTINGS_INDEX_ROW}"]`;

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
      return {
        enabled: row.dataset.indexEnabled ?? null,
        state: row.dataset.indexState ?? null,
        ready: row.dataset.ready ?? null,
        pending: row.dataset.pending ?? null,
        hasFailedBadge: Boolean(row.querySelector('[data-badge="failed"]')),
        fileCount: fileValue,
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
    return await readdir(INDEX_ROOT);
  } catch {
    return [];
  }
}

async function openIndexManagementPage() {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15000 });
  await $(sel(TID_SETTINGS_PAGE)).waitForDisplayed({ timeout: 15000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "contextEngine"), { timeout: 15000 });
  await $(sel(TID_SETTINGS_INDEX_SUMMARY)).waitForDisplayed({ timeout: 15000 });
}

describe("全局索引管理页（v3 单一管理入口）", () => {
  before(async () => {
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
        });
      },
    });
    await pinE2ELocale("en-US");
    await openIndexManagementPage();
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await rm(SECOND_WORKSPACE, { recursive: true, force: true }).catch(() => undefined);
    await clearAppData();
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
    }

    // 等待超过一个 3s 活跃轮询周期：如果列表走 getStatus 或自动建库，这里必然出现索引目录。
    await browser.pause(6000);
    expect(await listIndexWorkspaceDirs()).toEqual([]);
    expect((await readSummary()).totalBytes).toBe("0");
  });

  it("CIV3-02：行内启用是唯一建库入口，构建完成后统计与占用落库", async function () {
    this.timeout(180000);
    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_ENABLE)).toBe(true);
    await browser.waitUntil(
      async () => {
        const row = await readRow(paths.workspace);
        return row?.ready === "true" || row?.state === "error" || row?.hasFailedBadge === true;
      },
      { timeout: 150000, timeoutMsg: "行内启用没有收敛到 ready" },
    );
    const row = await readRow(paths.workspace);
    // data-index-state 只表达生命周期（idle/building/paused/error/disabled）；「建好了」由 data-ready 表达。
    expect(row?.enabled).toBe("true");
    expect(row?.ready).toBe("true");
    expect(row?.state).not.toBe("building");
    expect(row?.pending).toBe("");
    expect(Number((row?.fileCount ?? "0").replace(/[^0-9]/gu, ""))).toBeGreaterThan(0);

    // 只有被启用的工作区落库，另一个工作区仍然没有任何索引目录。
    const dirs = await listIndexWorkspaceDirs();
    expect(dirs.length).toBe(1);
    await browser.waitUntil(async () => Number((await readSummary()).totalBytes) > 0, {
      timeout: 20000,
      timeoutMsg: "汇总占用没有反映新索引",
    });
    expect((await readSummary()).enabledCount).toBe("1");
    // 第二行仍默认关闭：启用是逐工作区的动作。
    expect((await readRow(SECOND_WORKSPACE))?.enabled).toBe("false");
  });

  it("CIV3-03：关闭索引保留磁盘索引库，再次启用继续可用", async function () {
    this.timeout(120000);
    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_DISABLE)).toBe(true);
    await browser.waitUntil(
      async () => (await readRow(paths.workspace))?.enabled === "false",
      { timeout: 30000, timeoutMsg: "关闭索引后行没有回到未启用" },
    );
    const disabledRow = await readRow(paths.workspace);
    expect(disabledRow?.state).toBe("disabled");
    // 「关闭」不是「删除」：磁盘上的索引库必须保留。
    expect((await listIndexWorkspaceDirs()).length).toBe(1);

    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_ENABLE)).toBe(true);
    await browser.waitUntil(async () => (await readRow(paths.workspace))?.ready === "true", {
      timeout: 150000,
      timeoutMsg: "重新启用后没有回到 ready（复用同一份库）",
    });
    expect((await readRow(paths.workspace))?.enabled).toBe("true");
    expect((await listIndexWorkspaceDirs()).length).toBe(1);
  });

  it("CIV3-04：迁移索引根后只读列表仍能读到索引（自愈）", async function () {
    this.timeout(120000);
    const migratedRoot = join(paths.homeDir, ".zcode-index-migrated");
    await rm(migratedRoot, { recursive: true, force: true });
    const previousRootEnv = process.env.ZCODE_CONTEXT_INDEX_ROOT;
    process.env.ZCODE_CONTEXT_INDEX_ROOT = INDEX_ROOT;
    try {
      // 动态导入：本机 node_modules 可能是旧快照；没有 v3 API 时明确跳过而不是假通过。
      const servicesModule = (await import("@zcode/services/node")) as {
        createContextService?: () => {
          getIndexRootInfo?(): Promise<{ root: string; workspaceCount: number; totalBytes: number }>;
          migrateIndexRoot?(
            newRoot: string,
          ): Promise<{ root: string; workspaceCount: number; totalBytes: number }>;
          listIndexStatuses?(
            workspacePaths: readonly string[],
          ): Promise<Array<{ ready: boolean; fileCount: number; indexState?: string }>>;
        };
      };
      const service = servicesModule.createContextService?.();
      if (
        !service?.getIndexRootInfo ||
        !service.migrateIndexRoot ||
        !service.listIndexStatuses
      ) {
        this.skip();
        return;
      }
      const before = await service.getIndexRootInfo();
      expect(before.root).toBe(INDEX_ROOT);
      expect(before.workspaceCount).toBeGreaterThanOrEqual(1);

      const migrated = await service.migrateIndexRoot(migratedRoot);
      expect(migrated.root).toBe(migratedRoot);
      expect(migrated.workspaceCount).toBeGreaterThanOrEqual(1);
      expect(migrated.totalBytes).toBeGreaterThan(0);

      // 迁移不删旧副本：旧根仍完整存在（磁盘不是约束，丢索引才是）。
      expect((await listIndexWorkspaceDirs()).length).toBeGreaterThanOrEqual(1);
      // 自愈证据：新根上的复制库 + 摘要可直接被只读列表读到。
      const [status] = await service.listIndexStatuses([paths.workspace]);
      expect(status?.ready).toBe(true);
      expect(status?.fileCount).toBeGreaterThan(0);
    } finally {
      if (previousRootEnv === undefined) delete process.env.ZCODE_CONTEXT_INDEX_ROOT;
      else process.env.ZCODE_CONTEXT_INDEX_ROOT = previousRootEnv;
      await rm(migratedRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("CIV3-05：删除索引需要输入确认词，删除后行回未启用且目录移除", async function () {
    this.timeout(120000);
    expect(await clickRowAction(paths.workspace, TID_SETTINGS_INDEX_ROW_DELETE)).toBe(true);
    await $(sel(TID_SETTINGS_INDEX_DELETE_DIALOG)).waitForDisplayed({ timeout: 10000 });

    const confirmButton = $(sel(TID_SETTINGS_INDEX_DELETE_CONFIRM));
    await confirmButton.waitForDisplayed();
    expect(await confirmButton.isEnabled()).toBe(false);

    await setInputValueByTestIdDom(TID_SETTINGS_INDEX_DELETE_WORD, "delete");
    expect(await confirmButton.isEnabled()).toBe(false);
    await setInputValueByTestIdDom(TID_SETTINGS_INDEX_DELETE_WORD, "DELETE");
    await browser.waitUntil(async () => confirmButton.isEnabled(), {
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
    expect((await readRow(paths.workspace))?.ready).toBe("false");
    expect((await readRow(paths.workspace))?.enabled).toBe("false");
    await browser.waitUntil(async () => (await listIndexWorkspaceDirs()).length === 0, {
      timeout: 30000,
      timeoutMsg: "删除索引后磁盘目录仍在",
    });
    expect((await readSummary()).totalBytes).toBe("0");
  });
});
