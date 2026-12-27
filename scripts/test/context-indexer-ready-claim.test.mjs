import { describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  INDEX_SETTINGS_FILE,
  createContextEngine,
  forgetIndexEntry,
  getIndexEnablementId,
  readIndexSettings,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
} from "../../packages/context-engine/src/index.ts";
import {
  ContextSqliteStore,
  hasCompleteIndexMarker,
} from "../../packages/context-engine/src/sqliteStore.ts";

/**
 * 索引完成代的工程契约。
 *
 * `ready` 只能由 SQLite 中当前运行代的 complete 提交证明；文件数、旧的
 * `last_indexed_at` 或某次运行令牌都不能替代这个边界。这里直接走 store 的
 * 公开写入行为，避免把测试绑死在协调器的私有方法名或源码排版上。
 */

const silentLogger = { warn() {}, info() {}, debug() {}, error() {} };

function openStore() {
  const dir = mkdtempSync(join(tmpdir(), "zcode-ready-generation-"));
  const store = ContextSqliteStore.open(dir, silentLogger);
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { force: true, recursive: true });
    },
  };
}

describe("索引注册表清盘边界", () => {
  test("失败保留禁用条目，重启用拒绝旧清盘；重试仅移除目标根的目标库", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-index-forget-"));
    const rootA = join(root, "a");
    const rootB = join(root, "b");
    const target = join(root, "target");
    const sibling = join(root, "sibling");
    const key = resolveWorkspaceIndexKey(target);
    const targetDir = join(rootA, key);
    const erase = vi.fn(() => rm(targetDir, { recursive: true, force: true }));
    try {
      // 两个窗口更新同一张表，另一根又恰好有同路径工作区。只靠 enabled 或工作区路径不能判断归属。
      await Promise.all([setIndexEnabled(rootA, target, true), setIndexEnabled(rootA, sibling, true)]);
      await setIndexEnabled(rootB, target, true);
      const firstId = getIndexEnablementId(rootA, target);
      const siblingId = getIndexEnablementId(rootA, sibling);
      expect(firstId).toBeTruthy();
      expect(siblingId).toBeTruthy();
      const settingsB = await readFile(join(rootB, INDEX_SETTINGS_FILE), "utf8");
      const seed = async (dir, marker) => {
        const store = ContextSqliteStore.open(dir, silentLogger);
        try {
          store.setMeta("sentinel", marker);
        } finally {
          store.close();
        }
        return { path: store.dbPath, bytes: await readFile(store.dbPath) };
      };
      const targetDb = await seed(targetDir, "target in A");
      const siblingDb = await seed(join(rootA, resolveWorkspaceIndexKey(sibling)), "sibling in A");
      const otherDb = await seed(join(rootB, key), "target in B");
      await setIndexEnabled(rootA, target, false);
      const failure = new Error("fixture: deletion interrupted");
      await expect(forgetIndexEntry(rootA, target, async () => { throw failure; })).rejects.toBe(failure);
      expect((await readIndexSettings(rootA)).workspaces[key]).toMatchObject({ enabled: false });
      expect(await readFile(targetDb.path)).toEqual(targetDb.bytes);

      await setIndexEnabled(rootA, target, true);
      const nextId = getIndexEnablementId(rootA, target);
      expect(nextId).toBeTruthy();
      expect(nextId).not.toBe(firstId);
      await expect(forgetIndexEntry(rootA, target, erase)).rejects.toThrow(/enabled/i);
      expect(erase).not.toHaveBeenCalled();
      expect(getIndexEnablementId(rootA, target)).toBe(nextId);
      expect(await readFile(targetDb.path)).toEqual(targetDb.bytes);

      await setIndexEnabled(rootA, target, false);
      await forgetIndexEntry(rootA, target, erase);
      expect(erase).toHaveBeenCalledTimes(1);
      await expect(readFile(targetDb.path)).rejects.toMatchObject({ code: "ENOENT" });
      await forgetIndexEntry(rootA, target, erase);
      await expect(stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(siblingDb.path)).toEqual(siblingDb.bytes);
      expect(await readFile(otherDb.path)).toEqual(otherDb.bytes);
      const remaining = await readIndexSettings(rootA);
      expect(Object.keys(remaining.workspaces)).toEqual([resolveWorkspaceIndexKey(sibling)]);
      expect(getIndexEnablementId(rootA, sibling)).toBe(siblingId);
      expect(await readFile(join(rootB, INDEX_SETTINGS_FILE), "utf8")).toBe(settingsB);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("ContextSqliteStore 的完成代契约", () => {
  test("只有当前完成代能发布 ready，旧代迟到成功不得覆盖它", () => {
    const { store, cleanup } = openStore();
    try {
      const firstGeneration = store.beginIndexBuild();
      expect(store.completeIndexBuild(firstGeneration, 100)).toBe(true);
      expect(hasCompleteIndexMarker(store)).toBe(true);

      const currentGeneration = store.beginIndexBuild();
      expect(currentGeneration).not.toBe(firstGeneration);
      expect(hasCompleteIndexMarker(store)).toBe(false);

      // 旧代的迟到成功不能把 building 重新冒充 complete，也不能覆盖旧时间戳。
      expect(store.completeIndexBuild(firstGeneration, 200)).toBe(false);
      expect(hasCompleteIndexMarker(store)).toBe(false);
      expect(store.getMeta("last_indexed_at")).toBe("100");

      // 新代自己的失败诊断也不能被旧代迟到完成清掉。
      store.setMeta("last_error", "newer generation failure");
      expect(store.completeIndexBuild(firstGeneration, 200)).toBe(false);
      expect(store.getMeta("last_error")).toBe("newer generation failure");

      // 当前代完成才是发布 ready 与新完成时间的唯一线性化点。
      expect(store.completeIndexBuild(currentGeneration, 400)).toBe(true);
      expect(hasCompleteIndexMarker(store)).toBe(true);
      expect(store.getMeta("last_indexed_at")).toBe("400");
    } finally {
      cleanup();
    }
  });

  test("另一连接读到缺失的 schema 对象时必须报错，不得替换主库或正在使用的 WAL/SHM", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-index-open-error-"));
    const files = async (dbPath) => Promise.all(["", "-wal", "-shm"].map(async (suffix) => {
      // 读连接会更新 SHM 锁位，核对文件身份而不是把合法锁变化误报成替换。
      const { dev, ino } = await stat(`${dbPath}${suffix}`, { bigint: true });
      return { dev, ino };
    }));
    try {
      const writer = ContextSqliteStore.open(dir, silentLogger);
      try {
        writer.setMeta("sentinel", "committed in WAL");
        const generation = writer.beginIndexBuild();
        expect(writer.completeIndexBuild(generation, 100)).toBe(true);
        writer.db.exec("DROP TRIGGER chunks_trigram_ai");
        const before = await files(writer.dbPath);
        expect(() => ContextSqliteStore.open(dir, silentLogger).close()).toThrow(/chunks_trigram_ai/);
        expect(await files(writer.dbPath)).toEqual(before);
        expect(writer.getMeta("sentinel")).toBe("committed in WAL");
        expect(writer.getIndexMarker()).toMatchObject({ complete: true, generation, lastIndexedAt: 100 });
      } finally {
        writer.close();
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("完成标记被 SQLite 跳过时，完成时间与错误清理一并回滚", () => {
    const { store, cleanup } = openStore();
    try {
      expect(store.completeIndexBuild(store.beginIndexBuild(), 100)).toBe(true);
      const generation = store.beginIndexBuild();
      store.setMeta("last_error", "previous failure");
      // RAISE(IGNORE) 不抛 SQL 异常，不能用事务回调返回就推断最后一个字段写入成功。
      store.db.exec(`CREATE TRIGGER skip_complete BEFORE INSERT ON meta
        WHEN NEW.key = 'index_build_state' AND NEW.value = 'complete'
        BEGIN SELECT RAISE(IGNORE); END`);
      expect(() => store.completeIndexBuild(generation, 200)).toThrow();
      expect(store.getIndexMarker()).toEqual({
        complete: false, generation, lastIndexedAt: 100, lastError: "previous failure",
      });
      expect(store.getMeta("index_build_state")).toBe("building");
      store.db.exec("DROP TRIGGER skip_complete");
      expect(store.completeIndexBuild(generation, 300)).toBe(true);
      expect(store.getStats()).toMatchObject({
        complete: true, generation, lastIndexedAt: 300, lastError: null, fileCount: 0,
      });
    } finally {
      cleanup();
    }
  });

  test("非法完成时间不能把 building 代签成 complete", () => {
    const { store, cleanup } = openStore();
    try {
      const generation = store.beginIndexBuild();
      expect(() => store.completeIndexBuild(generation, 0)).toThrow(
        "invalid index completion timestamp",
      );
      expect(store.getIndexMarker()).toMatchObject({
        complete: false,
        generation,
        lastIndexedAt: null,
      });
      expect(store.getMeta("index_build_state")).toBe("building");
    } finally {
      cleanup();
    }
  });

  test("没有完成代时只兼容旧库的正数 last_indexed_at，building 标记优先", () => {
    const { store, cleanup } = openStore();
    try {
      // 这是 §2.4 允许的旧库兼容路径：没有 build marker 才能使用旧时间戳。
      store.setMeta("last_indexed_at", "500");
      expect(hasCompleteIndexMarker(store)).toBe(true);

      store.beginIndexBuild();
      expect(hasCompleteIndexMarker(store)).toBe(false);

      // 旧时间戳仍在，但当前代未完成，不能据此恢复 ready。
      expect(store.getMeta("last_indexed_at")).toBe("500");
    } finally {
      cleanup();
    }
  });

  test("非正数或非法旧时间戳不能伪造 ready", () => {
    for (const value of ["0", "-1", "NaN", "", "not-a-time"]) {
      const { store, cleanup } = openStore();
      try {
        if (value !== "") store.setMeta("last_indexed_at", value);
        expect(hasCompleteIndexMarker(store)).toBe(false);
      } finally {
        cleanup();
      }
    }
  });

  test("重启后首次 applyFileChanges 只索引通知文件，不把未通知文件带入", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-ready-apply-workspace-"));
    const cacheDir = mkdtempSync(join(tmpdir(), "zcode-ready-apply-cache-"));
    try {
      const targetPath = join(workspace, "target.ts");
      writeFileSync(targetPath, "export const targetBefore = 1;\n", "utf8");

      const first = createContextEngine({ cacheDir });
      try {
        await first.refresh(workspace);
        expect(first.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, fileCount: 1 });
      } finally {
        await first.dispose();
      }

      // 这个文件存在于磁盘，但没有进入变更通知；首次增量调用不能借机全仓扫描。
      writeFileSync(
        join(workspace, "unnotified.ts"),
        "export const UNNOTIFIED_READY_CLAIM = 1;\n",
        "utf8",
      );
      writeFileSync(targetPath, "export const targetAfter = 2;\n", "utf8");

      const restarted = createContextEngine({ cacheDir });
      try {
        // 冷 getStatus 不能为了认领旧代打开 SQLite；首次增量才读完成凭据。
        const opened = vi.spyOn(ContextSqliteStore, "open");
        try {
          expect(restarted.getStatus(workspace)).toMatchObject({
            ready: false,
            indexing: false,
            fileCount: 0,
            lastIndexedAt: null,
            readyChannels: { fts: false, symbols: false, vectors: false, graph: false },
          });
          expect(opened).not.toHaveBeenCalled();
          await restarted.applyFileChanges(workspace, ["target.ts"]);
          expect(opened).toHaveBeenCalledTimes(1);
        } finally {
          opened.mockRestore();
        }

        // 不补 refresh。若增量误排全量或仅启动任务就返回，必须在这个边界直接失败。
        expect(restarted.getStatus(workspace)).toMatchObject({
          ready: true,
          indexing: false,
          indexState: "idle",
          fileCount: 1,
          failedFileCount: 0,
          degradedFileCount: 0,
        });
        const persisted = ContextSqliteStore.open(join(cacheDir, resolveWorkspaceIndexKey(workspace)), silentLogger);
        try {
          // literal 允许有界扫盘；直接核对另一连接可见的文件和符号，不能拿一次零命中证明没写库。
          expect(persisted.getIndexMarker().complete).toBe(true);
          expect(persisted.db.prepare("SELECT file_path FROM files").all()).toEqual([{ file_path: "target.ts" }]);
          expect(persisted.db.prepare("SELECT name FROM symbols WHERE kind = 'variable'").all()).toEqual([
            { name: "targetAfter" },
          ]);
        } finally {
          persisted.close();
        }
        const unnotified = await restarted.queryContext({
          workspacePath: workspace,
          query: "UNNOTIFIED_READY_CLAIM",
          mode: "symbol",
        });
        expect(unnotified.items).toEqual([]);

        const changed = await restarted.queryContext({
          workspacePath: workspace,
          query: "targetAfter",
          mode: "symbol",
        });
        expect(changed.items).toContainEqual(expect.objectContaining({
          filePath: "target.ts",
          symbolName: "targetAfter",
          kind: "variable",
          matchReasons: expect.arrayContaining(["symbol_exact"]),
          snippet: expect.stringContaining("targetAfter = 2"),
        }));
      } finally {
        await restarted.dispose();
      }
    } finally {
      rmSync(workspace, { force: true, recursive: true });
      rmSync(cacheDir, { force: true, recursive: true });
    }
  });

  test("重启后从未完成代恢复会重新水合引用，符号追溯不能依赖旧进程内存", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-ready-refs-workspace-"));
    const cacheDir = mkdtempSync(join(tmpdir(), "zcode-ready-refs-cache-"));
    try {
      const targetPath = join(workspace, "target.ts");
      const callerPath = join(workspace, "caller.ts");
      writeFileSync(
        targetPath,
        "export function readyReferenceTarget(): number { return 1; }\n",
        "utf8",
      );
      writeFileSync(
        callerPath,
        'import { readyReferenceTarget } from "./target";\n' +
          "export function readyReferenceCaller(): number { return readyReferenceTarget(); }\n",
        "utf8",
      );

      // 另留一条完全不改源码的调用链；只改目标和调用方会绕过 mtime/hash 快筛，测不出漏补边。
      await writeFile(join(workspace, "stable.ts"), "export function steadyTarget() { return 3; }\n");
      await writeFile(
        join(workspace, "steadyCaller.ts"),
        'import { steadyTarget } from "./stable";\nexport function steadyCaller() { return steadyTarget(); }\n',
      );
      const first = createContextEngine({ cacheDir });
      try {
        await first.refresh(workspace);
        expect(first.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, fileCount: 4 });
        const before = await first.traceReferences({ workspacePath: workspace, symbol: "steadyTarget" });
        expect(before.callSites).toContainEqual(expect.objectContaining({
          filePath: "steadyCaller.ts", line: 2, kind: "call",
        }));
      } finally {
        await first.dispose();
      }

      // 一条调用链改名，另一条保持文件元数据与哈希不变，两条都必须恢复。
      writeFileSync(
        targetPath,
        "export function readyReferenceTargetV2(): number { return 2; }\n",
        "utf8",
      );
      writeFileSync(
        callerPath,
        'import { readyReferenceTargetV2 } from "./target";\n' +
          "export function readyReferenceCaller(): number { return readyReferenceTargetV2(); }\n",
        "utf8",
      );
      const interrupted = ContextSqliteStore.open(
        join(cacheDir, resolveWorkspaceIndexKey(workspace)),
        silentLogger,
      );
      try {
        expect(interrupted.getIndexMarker().complete).toBe(true);
        const generation = interrupted.beginIndexBuild();
        // 模拟已经写入文件但尚未完成边重建的真实磁盘状态，不能让上轮成功留下的边代答。
        interrupted.clearAllEdgesInTransaction();
        expect(interrupted.getStats()).toMatchObject({
          complete: false, generation, fileCount: 4, edgeCount: 0,
        });
      } finally {
        interrupted.close();
      }

      const restarted = createContextEngine({ cacheDir });
      try {
        // 冷读不能冒领完成；真正查询打开旧库后，旧时间戳与部分文件也不能签发 ready。
        const live = await restarted.queryContext({
          workspacePath: workspace, query: "readyReferenceTargetV2", mode: "literal",
        });
        expect(live.indexMiss).toBe(true);
        expect(live.items.map((item) => item.filePath).sort()).toEqual(["caller.ts", "target.ts"]);
        expect(restarted.getStatus(workspace)).toMatchObject({
          ready: false, indexing: false, fileCount: 4, edgeCount: 0,
          readyChannels: { fts: false, symbols: false, vectors: false, graph: false },
        });
        // 新进程没有 refsByFile；未完成代的 refresh 必须从磁盘重新解析并重绑引用边。
        await restarted.refresh(workspace);
        expect(restarted.getStatus(workspace)).toMatchObject({
          ready: true, indexing: false, fileCount: 4, failedFileCount: 0, degradedFileCount: 0,
        });
        const steady = await restarted.traceReferences({ workspacePath: workspace, symbol: "steadyTarget" });
        expect(steady.callSites).toContainEqual(expect.objectContaining({
          filePath: "steadyCaller.ts", line: 2, kind: "call",
        }));
        const obsolete = await restarted.traceReferences({ workspacePath: workspace, symbol: "readyReferenceTarget" });
        expect(obsolete.definitions).toEqual([]);
        expect(obsolete.callSites).toEqual([]);
        const traced = await restarted.traceReferences({
          workspacePath: workspace,
          symbol: "readyReferenceTargetV2",
        });

        expect(
          traced.definitions.some(
            (definition) =>
              definition.filePath === "target.ts" &&
              definition.symbolName === "readyReferenceTargetV2",
          ),
        ).toBe(true);
        expect(
          traced.callSites.some(
            (site) => site.filePath === "caller.ts" && site.kind === "call",
          ),
        ).toBe(true);
      } finally {
        await restarted.dispose();
      }
    } finally {
      rmSync(workspace, { force: true, recursive: true });
      rmSync(cacheDir, { force: true, recursive: true });
    }
  });
});
