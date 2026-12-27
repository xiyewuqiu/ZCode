import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_SQLITE_FILE,
  classifyPromptEnhanceIndexStatus,
  createContextEngine,
  isContextIndexLifecycle,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
  type ContextEngine,
} from "@zcode/context-engine";
import { disposeContextEngines, getContextEngine } from "../src/context-engine/index.js";

// 只在指定源码的真实读取边界注入阻塞或 EACCES；保留扫描、授权代校验与 SQLite 事务。
const beforeRead = vi.hoisted(() => new Map<string, () => void | Promise<void>>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const hook = beforeRead.get(String(args[0]));
      if (hook) await hook();
      return fs.open(...args);
    },
  };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openIndexDb(cacheDir: string, workspace: string): DatabaseSync {
  return new DatabaseSync(join(cacheDir, resolveWorkspaceIndexKey(workspace), CONTEXT_SQLITE_FILE));
}

function readBuildMarker(db: DatabaseSync) {
  return db.prepare(`SELECT
    (SELECT value FROM meta WHERE key='index_build_generation') AS generation,
    (SELECT value FROM meta WHERE key='index_build_state') AS state,
    (SELECT value FROM meta WHERE key='last_indexed_at') AS indexedAt`).get()!;
}

// 重启后没有本地暂停/取消令牌。不能先 cancel，否则测不出首查误抢另一连接的 building 代。
async function readPersistedStatus(engine: ContextEngine, workspacePath: string) {
  expect(engine.getStatus(workspacePath)).toMatchObject({
    ready: false, indexing: false, indexState: "idle", fileCount: 0, lastIndexedAt: null,
    lineageIndexing: false, vectorIndexing: false,
    readyChannels: { fts: false, symbols: false, graph: false, vectors: false },
  });
  await engine.queryContext({ workspacePath, query: "restartProbe", mode: "lexical" });
  return engine.getStatus(workspacePath);
}

// 批事务提交后会让出事件循环；只在可见行数已变、下一批尚未完成时交错请求。
async function observeFirstCommit(engine: ContextEngine, workspace: string, initialCount: number) {
  const deadline = AbortSignal.timeout(10_000);
  let batch = engine.getStatus(workspace);
  while (batch.indexing && batch.fileCount === initialCount) {
    deadline.throwIfAborted();
    await nextTurn();
    batch = engine.getStatus(workspace);
  }
  expect(batch).toMatchObject({
    ready: false, indexing: true,
    readyChannels: { fts: false, symbols: false, graph: false, vectors: false },
  });
  expect(batch.fileCount).not.toBe(initialCount);
  return batch;
}

afterEach(async () => {
  beforeRead.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Context Engine v3 kernel (M1 literal/regex, M2 lifecycle, M3 language matrix)", () => {
  it("extracts Dart/Flutter symbols and merges function_signature with its sibling function_body", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-dart-");
    const cacheDir = await makeTempDir("zcode-ce-v3-dart-cache-");
    await mkdir(join(workspace, "lib"), { recursive: true });
    await writeFile(
      join(workspace, "lib", "widget.dart"),
      [
        "import 'package:flutter/material.dart';",
        "",
        "/// Doc for MyWidget.",
        "@immutable",
        "class MyWidget extends StatelessWidget {",
        "  const MyWidget({required this.title});",
        "",
        "  final String title = 'demo';",
        "",
        "  @override",
        "  Widget build(BuildContext context) {",
        "    return Text(title);",
        "  }",
        "}",
        "",
        "int topLevel(int a) => a + 1;",
        "",
      ].join("\n"),
      "utf8",
    );

    const engine = createContextEngine({ cacheDir });
    try {
      await engine.refresh(workspace);
      const status = engine.getStatus(workspace);
      expect(status.ready).toBe(true);
      expect(status.symbolCount).toBeGreaterThanOrEqual(4);
      expect(status.degradedFileCount ?? 0).toBe(0);

      // RepoMap 输出 `signature (start-end)`：直接证明 build 的跨度包含函数体（10-13），
      // 而不只是 function_signature 的那一行。
      const repoMap = await engine.getRepoSymbolMap({
        workspacePath: workspace,
        focusFiles: ["lib/widget.dart"],
        budgetTokens: 2_000,
      });
      expect(repoMap.text).toContain("MyWidget");
      // 类起始行包含 @immutable（annotation 是 class_definition 的子节点），所以是 4 而不是 3。
      expect(repoMap.text).toContain("(4-14)");
      expect(repoMap.text).toContain("build");
      expect(repoMap.text).toContain("(10-13)");
      expect(repoMap.text).toContain("topLevel");

      const found = await engine.queryContext({ workspacePath: workspace, query: "MyWidget" });
      const widgetHit = found.items.find((item) => item.filePath === "lib/widget.dart");
      expect(widgetHit).toBeDefined();
      expect(widgetHit!.startLine).toBeLessThanOrEqual(4);
      expect(widgetHit!.endLine).toBeGreaterThanOrEqual(13);

      // refresh 幂等：无变更的第二次刷新不得增加任何行计数。
      const before = engine.getStatus(workspace);
      await engine.refresh(workspace);
      const after = engine.getStatus(workspace);
      expect(after.fileCount).toBe(before.fileCount);
      expect(after.symbolCount).toBe(before.symbolCount);
      expect(after.chunkCount).toBe(before.chunkCount);
      expect(after.edgeCount).toBe(before.edgeCount);
    } finally {
      await engine.dispose();
    }
  }, 30_000);

  it("indexes one fixture per newly registered language with symbols and text chunks", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-langs-");
    const cacheDir = await makeTempDir("zcode-ce-v3-langs-cache-");
    await mkdir(join(workspace, "src"), { recursive: true });

    const fixtures: Array<{ path: string; source: string; symbol: string }> = [
      {
        path: "src/dart_widget.dart",
        source: [
          "class DartWidget {",
          "  void render() {}",
          "}",
          "",
          "int dart_widget_fn(int a) => a + 1;",
          "",
        ].join("\n"),
        symbol: "DartWidget",
      },
      {
        path: "src/JavaWidget.java",
        source: ["public class JavaWidget {", "  public void render() {}", "}", ""].join("\n"),
        symbol: "JavaWidget",
      },
      {
        path: "src/CSharpWidget.cs",
        source: ["public class CSharpWidget {", "    public void Render() {}", "}", ""].join("\n"),
        symbol: "CSharpWidget",
      },
      {
        path: "src/CppWidget.cpp",
        source: [
          "class CppWidget {",
          " public:",
          "  void render();",
          "};",
          "",
          "int cpp_widget_fn() { return 1; }",
          "",
        ].join("\n"),
        symbol: "CppWidget",
      },
      {
        path: "src/c_widget.c",
        source: [
          "struct CWidget {",
          "  int x;",
          "};",
          "",
          "int c_widget_fn(void) { return 1; }",
          "",
        ].join("\n"),
        symbol: "CWidget",
      },
      {
        path: "src/PhpWidget.php",
        source: [
          "<?php",
          "class PhpWidget {",
          "    public function render(): void {}",
          "}",
          "function php_widget_fn(): int { return 1; }",
          "",
        ].join("\n"),
        symbol: "PhpWidget",
      },
      {
        path: "src/ruby_widget.rb",
        source: ["class RubyWidget", "  def render; end", "end", "", "def ruby_widget_fn; end", ""].join(
          "\n",
        ),
        symbol: "RubyWidget",
      },
      {
        path: "src/bash_widget.sh",
        source: ["bash_widget() {", "  echo hi", "}", ""].join("\n"),
        symbol: "bash_widget",
      },
      {
        path: "src/KotlinWidget.kt",
        source: ["class KotlinWidget {", "    fun render() {}", "}", "", "fun kotlin_widget_fn(): Int = 1", ""].join(
          "\n",
        ),
        symbol: "KotlinWidget",
      },
      {
        path: "src/SwiftWidget.swift",
        source: [
          "class SwiftWidget {",
          "    func render() {}",
          "}",
          "",
          "func swift_widget_fn() -> Int { return 1 }",
          "",
        ].join("\n"),
        symbol: "SwiftWidget",
      },
      {
        path: "src/ScalaWidget.scala",
        source: [
          "class ScalaWidget {",
          "  def render(): Unit = {}",
          "}",
          "",
          "object ScalaWidgetHelper {",
          "  def build(): Int = 1",
          "}",
          "",
        ].join("\n"),
        symbol: "ScalaWidget",
      },
      {
        path: "src/lua_widget.lua",
        source: [
          "local LuaWidget = {}",
          "function LuaWidget.render() end",
          "function lua_widget_fn() end",
          "",
        ].join("\n"),
        symbol: "LuaWidget",
      },
    ];

    for (const fixture of fixtures) {
      await writeFile(join(workspace, fixture.path), fixture.source, "utf8");
    }

    const engine = createContextEngine({ cacheDir });
    try {
      await engine.refresh(workspace);
      const status = engine.getStatus(workspace);
      expect(status.fileCount).toBe(fixtures.length);
      expect(status.chunkCount ?? 0).toBeGreaterThanOrEqual(fixtures.length);
      expect(status.symbolCount).toBeGreaterThanOrEqual(fixtures.length);
      // 注册表里的语言都必须真的加载到 grammar：任何降级都会在这里暴露。
      expect(status.degradedFileCount ?? 0).toBe(0);

      for (const fixture of fixtures) {
        const res = await engine.queryContext({
          workspacePath: workspace,
          query: fixture.symbol,
        });
        expect(
          res.items.some((item) => item.filePath === fixture.path),
          `${fixture.path} should expose symbol ${fixture.symbol}`,
        ).toBe(true);
      }
    } finally {
      await engine.dispose();
    }
  }, 30_000);

  it("returns before the first build, retains a cancelled batch and resumes only on demand", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-cold-");
    const cacheDir = await makeTempDir("zcode-ce-v3-cold-cache-");
    // 超过单批 40 文件，在提交后的事件循环让步点截停，不靠机器耗时猜索引进度。
    const files = Array.from({ length: 41 }, (_, i) => `mod-${i}.ts`);
    await Promise.all(files.map((file, i) =>
      writeFile(join(workspace, file), `export const coldStartProbe${i} = ${i};\n`),
    ));

    const engine = createContextEngine({ cacheDir });
    let committed = 0;
    let interrupted: ReturnType<typeof readBuildMarker>;
    try {
      if (!isContextIndexLifecycle(engine)) throw new Error("lifecycle methods missing");
      expect(engine.getStatus(workspace)).toMatchObject({ ready: false, indexing: false });
      expect(await readdir(cacheDir)).toEqual([]);
      const cold = await engine.queryContext({ workspacePath: workspace, query: "coldStartProbe0" });
      expect(cold.items).toHaveLength(0);
      expect(engine.getStatus(workspace)).toMatchObject({ ready: false, indexing: true });

      const running = engine.refresh(workspace); // 加入首查已启动的构建，等待同一代退出。
      const batch = await observeFirstCommit(engine, workspace, 0);
      committed = batch.fileCount;
      expect(committed).toBeGreaterThan(0);
      expect(committed).toBeLessThan(files.length);
      expect(batch.chunkCount ?? 0).toBeGreaterThan(0);
      expect(batch.lastIndexedAt).toBeNull();
      const db = openIndexDb(cacheDir, workspace);
      try {
        interrupted = readBuildMarker(db);
        expect(interrupted).toMatchObject({ generation: expect.any(String), state: "building", indexedAt: null });
        engine.cancel(workspace);
        expect(engine.getStatus(workspace)).toMatchObject({
          indexState: "idle", indexing: false, ready: false, fileCount: committed,
          readyChannels: { fts: false, symbols: false, graph: false, vectors: false },
        });
        await running;
        // 不能只看本地 idle：旧任务退出时不得追加文件或给这代补签完成。
        expect(readBuildMarker(db)).toEqual(interrupted);
        expect(db.prepare("SELECT COUNT(*) AS n FROM files").get()?.n).toBe(committed);
      } finally {
        db.close();
      }
      await writeFile(join(workspace, "late.ts"), "export const diskOnlyMarker = 1;\n");
      const peer = createContextEngine({ cacheDir });
      try {
        // 另一连接没有收到本地 cancel，不能让监听通知或查询抢走磁盘上的 building 代。
        await peer.applyFileChanges(workspace, ["late.ts"]);
        const live = await peer.queryContext({ workspacePath: workspace, query: "diskOnlyMarker", mode: "literal" });
        expect(live).toMatchObject({ indexMiss: true, items: [{ filePath: "late.ts" }] });
        expect(peer.getStatus(workspace)).toMatchObject({
          ready: false, indexing: false, fileCount: committed, lastIndexedAt: null,
        });
      } finally {
        await peer.dispose();
      }

      await engine.applyFileChanges(workspace, ["late.ts"]);
      const fallback = await engine.queryContext({
        workspacePath: workspace, query: "diskOnlyMarker", mode: "literal",
      });
      expect(fallback.indexMiss).toBe(true);
      expect(fallback.items[0]?.filePath).toBe("late.ts");
      expect(engine.getStatus(workspace)).toMatchObject({
        ready: false, indexing: false, fileCount: committed, lastIndexedAt: null,
      });
    } finally {
      await engine.dispose();
    }

    const restarted = createContextEngine({ cacheDir });
    try {
      expect(await readPersistedStatus(restarted, workspace)).toMatchObject({
        ready: false, indexing: false, fileCount: committed, lastIndexedAt: null,
      });
      const db = openIndexDb(cacheDir, workspace);
      try {
        expect(readBuildMarker(db)).toEqual(interrupted);
        await restarted.refresh(workspace);
        const resumed = readBuildMarker(db);
        expect(resumed).toMatchObject({ state: "complete", generation: expect.any(String) });
        expect(resumed.generation).not.toBe(interrupted.generation);
      } finally {
        db.close();
      }
      expect(restarted.getStatus(workspace)).toMatchObject({ ready: true, fileCount: files.length + 1 });
      const warm = await restarted.queryContext({ workspacePath: workspace, query: "coldStartProbe0" });
      expect(warm.items.some((item) => item.filePath === "mod-0.ts")).toBe(true);
    } finally {
      await restarted.dispose();
    }
  }, 30_000);

  it("revokes an admitted CLI update when another window disables and re-enables during file IO", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-revoke-");
    const cacheDir = await makeTempDir("zcode-ce-v3-revoke-cache-");
    const context = { workspaceRoot: workspace, contextIndexRoot: cacheDir };
    await setIndexEnabled(cacheDir, workspace, true);
    const previous = getContextEngine(context);
    try {
      await previous.refresh(workspace);
      const path = join(workspace, "late.ts");
      await writeFile(path, "export function lateWrite() {}\n");
      const source = await realpath(path);
      const db = openIndexDb(cacheDir, workspace);
      try {
        const before = readBuildMarker(db);
        expect(before).toMatchObject({ state: "complete", generation: expect.any(String) });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        beforeRead.set(source, () => {
          entered.resolve();
          return release.promise;
        });
        const writing = previous.applyFileChanges(workspace, ["late.ts"]);
        try {
          // 如果通知被错误丢弃或提前返回，不能一直等一个不会到达的读取点。
          expect(await Promise.race([entered.promise.then(() => true), writing.then(() => false)])).toBe(true);
          // 模拟另一窗口直接改共享开关。放行前不能调用旧 facade 或 get/peek 替内核撤销旧代。
          await setIndexEnabled(cacheDir, workspace, false);
          await setIndexEnabled(cacheDir, workspace, true);
        } finally {
          beforeRead.delete(source);
          release.resolve();
          await writing;
        }
        expect(readBuildMarker(db)).toEqual(before);
        expect(db.prepare("SELECT file_path FROM files").all()).toEqual([]);

        const current = getContextEngine(context);
        expect(current).not.toBe(previous);
        await current.applyFileChanges(workspace, ["late.ts"]);
        expect(current.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, fileCount: 1 });
        expect(db.prepare("SELECT file_path FROM files").all()).toEqual([{ file_path: "late.ts" }]);
        expect(readBuildMarker(db).generation).not.toBe(before.generation);
      } finally {
        db.close();
      }
    } finally {
      await disposeContextEngines();
    }
  });

  it("stops an incremental writer between its committed delete and a superseded upsert", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-takeover-");
    const cacheDir = await makeTempDir("zcode-ce-v3-takeover-cache-");
    const engine = createContextEngine({ cacheDir });
    try {
      await writeFile(join(workspace, "old.ts"), "export const oldName = 1;\n");
      await engine.refresh(workspace);
      const before = engine.getStatus(workspace);
      expect(before).toMatchObject({ ready: true, fileCount: 1 });
      expect(before.lastIndexedAt).toBeGreaterThan(0);
      await rm(join(workspace, "old.ts"));
      await writeFile(join(workspace, "new.ts"), "export const newName = 2;\n");
      const db = openIndexDb(cacheDir, workspace);
      try {
        // 删除与插入分属两次提交。新写者仍是 building，只比状态或只在收尾验代都挡不住旧插入。
        const writing = engine.applyFileChanges(workspace, ["old.ts", "new.ts"]);
        const batch = await observeFirstCommit(engine, workspace, 1);
        expect(batch).toMatchObject({ fileCount: 0, lastIndexedAt: before.lastIndexedAt });
        db.exec(`INSERT OR REPLACE INTO meta(key, value) VALUES
          ('index_build_generation', 'replacement'), ('last_error', 'replacement failure');`);
        await writing;
        expect(db.prepare("SELECT file_path FROM files").all()).toEqual([]);
        expect(db.prepare("SELECT value FROM meta WHERE key='index_build_generation'").get()?.value).toBe("replacement");
        expect(engine.getStatus(workspace)).toMatchObject({
          ready: false, indexing: false, fileCount: 0, chunkCount: 0,
          lastIndexedAt: before.lastIndexedAt, lastError: "replacement failure",
        });
      } finally {
        db.close();
      }
    } finally {
      await engine.dispose();
    }
  });

  it("reopens a complete empty index and tracks external changes to completion evidence", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-empty-");
    const cacheDir = await makeTempDir("zcode-ce-v3-empty-cache-");
    const first = createContextEngine({ cacheDir });
    try {
      await first.refresh(workspace);
      expect(first.getStatus(workspace)).toMatchObject({ ready: true, fileCount: 0 });
    } finally {
      await first.dispose();
    }

    const db = openIndexDb(cacheDir, workspace);
    const reader = createContextEngine({ cacheDir, cacheTtlMs: 0 });
    try {
      const status = () => reader.getStatus(workspace);
      const generation = db.prepare("SELECT value FROM meta WHERE key='index_build_generation'");
      const completed = generation.get()?.value;
      expect(completed).toEqual(expect.any(String));
      expect(status()).toMatchObject({ ready: false, indexing: false, indexState: "idle", fileCount: 0 });
      // 不暂停自动构建：若按零行推断未就绪，首次查询就会错误地抢走已完成的空仓代。
      const empty = await reader.queryContext({ workspacePath: workspace, query: "restartProbe", mode: "lexical" });
      expect(empty.items).toEqual([]);
      expect(status()).toMatchObject({
        ready: true, indexing: false, fileCount: 0, chunkCount: 0,
        readyChannels: { fts: true, symbols: true, graph: true, vectors: false },
      });
      expect(status().lastIndexedAt).toBeGreaterThan(0);
      expect(generation.get()?.value).toBe(completed);
      expect(db.prepare("SELECT value FROM meta WHERE key='index_build_state'").get()?.value).toBe("complete");
      // 同一驻留读端必须双向感知另一连接提交的代际；只有无标记的旧库才看正时间戳。
      db.exec("UPDATE meta SET value='building' WHERE key='index_build_state'");
      expect(status().ready).toBe(false);
      db.exec("UPDATE meta SET value='unknown' WHERE key='index_build_state'");
      expect(status().ready).toBe(false);
      db.exec("DELETE FROM meta WHERE key='index_build_state'");
      expect(status().ready).toBe(true);
      db.exec("UPDATE meta SET value='0' WHERE key='last_indexed_at'");
      expect(status().ready).toBe(false);
      db.exec("INSERT INTO meta(key, value) VALUES('index_build_state', 'complete')");
      expect(status()).toMatchObject({ ready: true, indexing: false });

      // 旧代落下 building 后在扫描处让出；另一连接换代并报错，旧代收尾不得补签或清错。
      const displaced = reader.refresh(workspace);
      expect(status()).toMatchObject({ ready: false, indexing: true });
      db.exec(`BEGIN;
        INSERT OR REPLACE INTO meta(key, value) VALUES
          ('index_build_generation', 'other-writer'), ('index_build_state', 'building'),
          ('last_error', 'newer failure'), ('last_indexed_at', '123');
        COMMIT;`);
      await displaced;
      expect(status()).toMatchObject({
        ready: false, indexing: false, lastError: "newer failure", lastIndexedAt: 123,
      });

      // 再次显式重建时只拒绝完成标记；同一事务里已经写入的完成时间也必须回滚。
      db.exec(`CREATE TRIGGER reject_completion BEFORE INSERT ON meta
        WHEN NEW.key='index_build_state' AND NEW.value='complete'
        BEGIN SELECT RAISE(ABORT, 'completion rejected'); END;`);
      await expect(reader.refresh(workspace)).rejects.toThrow("completion rejected");
      expect(status()).toMatchObject({
        ready: false, indexing: false, lastIndexedAt: 123, lastError: expect.stringContaining("completion rejected"),
      });
      expect(db.prepare("SELECT value FROM meta WHERE key='last_indexed_at'").get()?.value).toBe("123");
    } finally {
      db.close();
      await reader.dispose();
    }
  });

  it.each([false, true])("repairs unchanged callers after an edge write error (truncated retry: %s)", async (limitedRetry) => {
    const workspace = await makeTempDir("zcode-ce-v3-error-");
    const cacheDir = await makeTempDir("zcode-ce-v3-error-cache-");
    const first = createContextEngine({ cacheDir });
    try {
      await first.refresh(workspace);
      const db = openIndexDb(cacheDir, workspace);
      try {
        // 保留一个可辨认的旧完成时间，精确打断文件批次已提交、边尚未完成的窗口。
        db.exec(`UPDATE meta SET value='123' WHERE key='last_indexed_at';
          UPDATE meta SET value='1' WHERE key='truncated';
          CREATE TRIGGER fail_edge BEFORE INSERT ON edges
          BEGIN SELECT RAISE(ABORT, 'edge write interrupted'); END;`);
        await writeFile(join(workspace, "target.ts"), "export function targetFn() {}\n");
        await writeFile(join(workspace, "caller.ts"), 'import { targetFn } from "./target";\ntargetFn();\n');
        await expect(first.refresh(workspace)).rejects.toThrow("edge write interrupted");
        expect(first.getStatus(workspace)).toMatchObject({
          ready: false, indexing: false, fileCount: 2, lastIndexedAt: 123,
          indexState: "error", lastError: expect.stringContaining("edge write interrupted"),
        });
        expect(db.prepare("SELECT value FROM meta WHERE key='index_build_state'").get()?.value).toBe("building");
        db.exec("DROP TRIGGER fail_edge");
      } finally {
        db.close();
      }
    } finally {
      await first.dispose();
    }

    const restarted = createContextEngine({ cacheDir });
    try {
      expect(await readPersistedStatus(restarted, workspace)).toMatchObject({
        ready: false, fileCount: 2, edgeCount: 0, lastIndexedAt: 123, truncated: true,
        lastError: expect.stringContaining("edge write interrupted"),
      });
      // 上一代的截断要留到 complete，但不能影响本次整图重建对同名显式导入的解析。
      await writeFile(join(workspace, "alternate.ts"), "export function targetFn() {}\n");
      if (limitedRetry) {
        // 按文件名排序只扫到 alternate.ts。caller.ts 的旧文件行还在，但中断时没有写入调用边。
        const limited = createContextEngine({ cacheDir, maxFiles: 1 });
        try {
          await limited.refresh(workspace);
          expect(limited.getStatus(workspace)).toMatchObject({
            ready: true, truncated: true, fileCount: 3, edgeCount: 0,
          });
        } finally {
          await limited.dispose();
        }
      }
      await restarted.refresh(workspace);
      const status = restarted.getStatus(workspace);
      expect(status).toMatchObject({ ready: true, truncated: false });
      expect(status.lastError).toBeFalsy();
      const db = openIndexDb(cacheDir, workspace);
      try {
        const edge = db.prepare(`SELECT target_file FROM edges
          WHERE source_file='caller.ts' AND target_symbol='targetFn' AND kind='call'`).get();
        expect(edge?.target_file).toBe("target.ts");
      } finally {
        db.close();
      }
      const refs = await restarted.traceReferences({ workspacePath: workspace, symbol: "targetFn" });
      expect(refs.callSites).toContainEqual(expect.objectContaining({ filePath: "caller.ts", kind: "call" }));
    } finally {
      await restarted.dispose();
    }
  }, 30_000);

  it("keeps reference edges for unchanged files after restart plus a large change", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-edges-");
    const cacheDir = await makeTempDir("zcode-ce-v3-edges-cache-");
    await mkdir(join(workspace, "src"), { recursive: true });

    await writeFile(
      join(workspace, "src", "target.ts"),
      "export function targetFn(value: number): number {\n  return value * 2;\n}\n",
      "utf8",
    );
    await writeFile(
      join(workspace, "src", "caller.ts"),
      'import { targetFn } from "./target";\n\nexport function callTarget(value: number): number {\n  return targetFn(value);\n}\n',
      "utf8",
    );
    const fillerCount = 98;
    for (let i = 0; i < fillerCount; i += 1) {
      await writeFile(
        join(workspace, "src", `filler-${String(i).padStart(3, "0")}.ts`),
        `export function filler${i}(input: number): number {\n  return input + ${i};\n}\n`,
        "utf8",
      );
    }

    const first = createContextEngine({ cacheDir });
    let baselineEdgeCount = 0;
    try {
      await first.refresh(workspace);
      baselineEdgeCount = first.getStatus(workspace).edgeCount ?? 0;
      expect(baselineEdgeCount).toBeGreaterThan(0);
      const refs = await first.traceReferences({ workspacePath: workspace, symbol: "targetFn" });
      expect(refs.callSites).toContainEqual(
        expect.objectContaining({ filePath: "src/caller.ts", kind: "call" }),
      );
    } finally {
      await first.dispose();
    }

    // 重启后 refsByFile 为空；改动 >50% 文件会命中「整体重建边」分支。
    // 旧实现先 DELETE FROM edges 再按半份 refs 重建，会把 caller.ts 的调用边抹掉。
    for (let i = 0; i < 60; i += 1) {
      await writeFile(
        join(workspace, "src", `filler-${String(i).padStart(3, "0")}.ts`),
        `export function filler${i}(input: number): number {\n  return input + ${i} + 1;\n}\n`,
        "utf8",
      );
    }

    const second = createContextEngine({ cacheDir });
    try {
      await second.refresh(workspace);
      const status = second.getStatus(workspace);
      expect(status.ready).toBe(true);
      expect(status.edgeCount ?? 0).toBeGreaterThanOrEqual(baselineEdgeCount);
      const refs = await second.traceReferences({ workspacePath: workspace, symbol: "targetFn" });
      expect(refs.callSites).toContainEqual(
        expect.objectContaining({ filePath: "src/caller.ts", kind: "call" }),
      );
    } finally {
      await second.dispose();
    }
  }, 30_000);

  it("exposes only the notified change and clears the last caller for a resident reader", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-incremental-");
    const cacheDir = await makeTempDir("zcode-ce-v3-incremental-cache-");
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "src", "stable.ts"), 'export function stableTarget() { return "stable"; }\n');
    const changed = join(workspace, "src", "changed.ts");
    await writeFile(changed, [
      'import { stableTarget } from "./stable";',
      "export function oldIncrementalName() { return stableTarget(); }",
      "",
    ].join("\n"));

    const engine = createContextEngine({ cacheDir });
    const reader = createContextEngine({ cacheDir, cacheTtlMs: 0 });
    const trace = (symbol: string) => reader.traceReferences({ workspacePath: workspace, symbol });
    try {
      await engine.refresh(workspace);
      const db = openIndexDb(cacheDir, workspace);
      try {
        const before = readBuildMarker(db);
        expect(before).toMatchObject({ state: "complete", generation: expect.any(String) });
        const stable = db.prepare("SELECT sha256, updated_at FROM files WHERE file_path='src/stable.ts'");
        const beforeStable = stable.get();
        expect(beforeStable).toBeDefined();
        // 先冷读，再用真实追溯打开已有库；不能靠刷新或先查状态来更新读端的图。
        expect(reader.getStatus(workspace)).toMatchObject({
          ready: false, indexing: false, fileCount: 0, edgeCount: 0, lastIndexedAt: null,
        });
        const initial = await trace("stableTarget");
        expect(initial.filesScanned).toBe(1);
        expect(initial.callSites).toContainEqual(expect.objectContaining({
          filePath: "src/changed.ts", kind: "call", line: 2,
        }));
        expect((await trace("oldIncrementalName")).definitions).toContainEqual(expect.objectContaining({
          filePath: "src/changed.ts", symbolName: "oldIncrementalName",
        }));
        expect(reader.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, fileCount: 2 });
        expect(reader.getStatus(workspace).edgeCount).toBeGreaterThan(0);
        expect(readBuildMarker(db)).toEqual(before);

        // 删掉 import 和调用，保证大小变化，避免同毫秒等长改名命中 mtime/size 快筛。
        await writeFile(changed, 'export function newIncrementalName() { return "new"; }\n');
        await writeFile(join(workspace, "src", "unnotified.ts"), "export function unnotifiedIncrementalLeak() {}\n");
        await engine.applyFileChanges(workspace, ["src/changed.ts"]);
        const after = readBuildMarker(db);
        expect(after).toMatchObject({ state: "complete", generation: expect.any(String) });
        expect(after.generation).not.toBe(before.generation);
        expect(engine.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, fileCount: 2, edgeCount: 0 });
        expect(stable.get()).toEqual(beforeStable);
        expect(db.prepare("SELECT file_path FROM files ORDER BY file_path").all()).toEqual([
          { file_path: "src/changed.ts" }, { file_path: "src/stable.ts" },
        ]);

        // lexical 会按共同词项召回新名字，不能用模糊搜索的空数组证明旧定义已消失。
        const noReferences = { callSites: [], filesScanned: 0, truncated: false };
        expect(await trace("oldIncrementalName")).toMatchObject({ ...noReferences, definitions: [] });
        expect(await trace("stableTarget")).toMatchObject({
          ...noReferences, definitions: [{ filePath: "src/stable.ts", symbolName: "stableTarget" }],
        });
        expect(reader.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, fileCount: 2, edgeCount: 0 });
        const updated = await reader.queryContext({
          workspacePath: workspace, query: "newIncrementalName", mode: "symbol",
        });
        expect(updated.items).toContainEqual(expect.objectContaining({
          filePath: "src/changed.ts", symbolName: "newIncrementalName", matchReasons: expect.arrayContaining(["symbol_exact"]),
        }));
        await engine.applyFileChanges(workspace, ["src/changed.ts"]);
        expect(readBuildMarker(db)).toEqual(after);
      } finally {
        db.close();
      }
    } finally {
      await Promise.all([reader.dispose(), engine.dispose()]);
    }
  }, 30_000);

  it("distinguishes an unreadable root from a confirmed budget overrun before the first file commit", async () => {
    const parent = await realpath(await makeTempDir("zcode-ce-v3-coverage-"));
    const workspace = join(parent, "workspace");
    const engine = createContextEngine({ cacheDir: join(parent, "cache"), maxFiles: 1 });
    try {
      if (!isContextIndexLifecycle(engine)) throw new Error("lifecycle methods missing");
      // 不存在的目录稳定触发遍历失败，不依赖平台、权限位或测试进程的用户身份。
      await engine.refresh(workspace);
      expect(engine.getStatus(workspace)).toMatchObject({
        ready: false, indexState: "error", truncated: false, lastError: expect.stringContaining("scan incomplete"),
      });

      await mkdir(workspace);
      const first = join(workspace, "a.ts");
      await writeFile(first, "export const first = 1;\n");
      await writeFile(join(workspace, "z.ts"), "export const omitted = 2;\n");
      // 扫描已确认有第二个文件。此时中断首个文件读取，不能等到整批解析结束才登记超额。
      beforeRead.set(first, () => engine.pause(workspace));
      await engine.refresh(workspace);
      expect(engine.getStatus(workspace)).toMatchObject({
        ready: false, indexState: "paused", fileCount: 0, truncated: true,
      });
    } finally {
      await engine.dispose();
    }
  });

  it("persists file-budget truncation across restart and incremental writes until a complete scan", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-budget-");
    const cacheDir = await makeTempDir("zcode-ce-v3-budget-cache-");
    const options = { cacheDir, maxFiles: 1, cacheTtlMs: 0 };
    const engine = createContextEngine(options);
    const source = join(workspace, "a.ts");
    const omitted = join(workspace, "z.ts");
    try {
      await writeFile(source, "export const original = 1;\n");
      await engine.refresh(workspace);
      expect(engine.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, truncated: false });
      await writeFile(omitted, "export const outsideBudget = 2;\n");
      await engine.refresh(workspace);
      expect(engine.getStatus(workspace)).toMatchObject({ ready: true, fileCount: 1, truncated: true });
    } finally {
      await engine.dispose();
    }

    const resumed = createContextEngine(options);
    try {
      const status = await readPersistedStatus(resumed, workspace);
      expect(status).toMatchObject({ ready: true, indexing: false, fileCount: 1, truncated: true });
      expect(classifyPromptEnhanceIndexStatus(status)).toBe("partial");
      // 恰好删掉唯一已收录的文件，预算外的文件仍在；不能把“已知漏扫”降成普通空库。
      await rm(source);
      await resumed.applyFileChanges(workspace, ["a.ts"]);
      const noRows = resumed.getStatus(workspace);
      expect(noRows).toMatchObject({ ready: true, fileCount: 0, truncated: true });
      expect(classifyPromptEnhanceIndexStatus(noRows)).toBe("partial");
      await rm(omitted);
      await writeFile(source, "export const afterSave = 3;\n");
      // 此时全扫会清掉 truncated。增量既要提交新符号，又不能重新判定全仓覆盖范围。
      await resumed.applyFileChanges(workspace, ["a.ts", "a.ts"]);
      expect(resumed.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, fileCount: 1, truncated: true });
      const updated = await resumed.queryContext({ workspacePath: workspace, query: "afterSave", mode: "symbol" });
      expect(updated.items[0]?.symbolName).toBe("afterSave");
      await resumed.applyFileChanges(workspace, ["a.ts"]);
      expect(resumed.getStatus(workspace).truncated).toBe(true);
      // 已经遍历完不代表全扫完成。故意让签发 complete 的事务回滚，旧截断事实必须仍在。
      const db = openIndexDb(cacheDir, workspace);
      try {
        db.exec(`CREATE TRIGGER reject_complete BEFORE INSERT ON meta
          WHEN NEW.key='index_build_state' AND NEW.value='complete'
          BEGIN SELECT RAISE(ABORT, 'reject completion'); END;`);
        await expect(resumed.refresh(workspace)).rejects.toThrow(/reject completion/u);
        expect(resumed.getStatus(workspace)).toMatchObject({ ready: false, indexing: false, truncated: true });
        expect(db.prepare("SELECT value FROM meta WHERE key='truncated'").get()?.value).toBe("1");
        db.exec("DROP TRIGGER reject_complete");
      } finally {
        db.close();
      }
      await resumed.refresh(workspace);
      expect(resumed.getStatus(workspace)).toMatchObject({ ready: true, indexing: false, truncated: false });
    } finally {
      await resumed.dispose();
    }
  });

  it("coalesces root watcher changes without bypassing pause, cancel or an active scan", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-root-change-");
    const cacheDir = await makeTempDir("zcode-ce-v3-root-change-cache-");
    const engine = createContextEngine({ cacheDir });
    try {
      if (!isContextIndexLifecycle(engine)) throw new Error("lifecycle methods missing");
      await engine.refresh(workspace);
      const db = openIndexDb(cacheDir, workspace);
      try {
        // 从完整空库开始，用实际提交次数区分“丢了根通知”和“每个通知都重扫一次”。
        db.exec(`CREATE TABLE root_scans(state TEXT);
          CREATE TRIGGER log_root_scan AFTER INSERT ON meta
          WHEN NEW.key='index_build_state' AND NEW.value='complete'
          BEGIN INSERT INTO root_scans VALUES (NEW.value); END;`);
        const completed = () => db.prepare("SELECT COUNT(*) AS n FROM root_scans").get()?.n;
        await writeFile(join(workspace, "unreported.ts"), "export const unreported = 1;\n");
        // 只有明确的相对目录点才代表根，不能把普通归一化失败也升级为全扫。
        await engine.applyFileChanges(workspace, ["", "./", "src/..", workspace, "../outside.ts"]);
        expect(completed()).toBe(0);
        engine.pause(workspace);
        await engine.applyFileChanges(workspace, ["missing.ts", ".", "."]);
        expect(engine.getStatus(workspace)).toMatchObject({ indexState: "paused", indexing: false, fileCount: 0 });
        engine.resume(workspace);
        const deadline = AbortSignal.timeout(10_000);
        while (engine.getStatus(workspace).indexing) {
          deadline.throwIfAborted();
          await nextTurn();
        }
        expect(engine.getStatus(workspace)).toMatchObject({ ready: true, fileCount: 1 });
        expect(completed()).toBe(1);

        engine.pause(workspace);
        await engine.applyFileChanges(workspace, ["."]);
        engine.cancel(workspace);
        await engine.applyFileChanges(workspace, ["."]);
        engine.resume(workspace);
        expect(engine.getStatus(workspace).indexing).toBe(false);
        expect(completed()).toBe(1);

        // 首个根通知同步占住全量队列；扫描期间的后两次只能合并为一次后续重扫。
        const scanning = engine.applyFileChanges(workspace, ["."]);
        expect(engine.getStatus(workspace).indexing).toBe(true);
        await Promise.all([
          scanning,
          engine.applyFileChanges(workspace, ["."]),
          engine.applyFileChanges(workspace, ["."]),
        ]);
        expect(completed()).toBe(3);
      } finally {
        db.close();
      }
    } finally {
      await engine.dispose();
    }
  }, 30_000);

  it("honours a cold pause, reports committed rows as partial and coalesces early resumes", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-lifecycle-");
    const cacheDir = await makeTempDir("zcode-ce-v3-lifecycle-cache-");
    await writeFile(join(workspace, "probe.ts"), "export function pausedProbe() {}\n");
    const engine = createContextEngine({ cacheDir });
    try {
      if (!isContextIndexLifecycle(engine)) throw new Error("lifecycle methods missing");
      engine.pause(workspace);
      expect(await readdir(cacheDir)).toEqual([]);
      const cold = await engine.queryContext({ workspacePath: workspace, query: "pausedProbe" });
      expect(cold.items).toHaveLength(0);
      expect(engine.getStatus(workspace)).toMatchObject({
        indexState: "paused", indexing: false, ready: false,
      });

      // 从另一连接记录真实落盘顺序；旧代只准留下 building，两次继续也只补一代。
      const db = openIndexDb(cacheDir, workspace);
      try {
        db.exec(`CREATE TABLE build_log(state TEXT);
          CREATE TRIGGER log_state AFTER INSERT ON meta WHEN NEW.key='index_build_state'
          BEGIN INSERT INTO build_log VALUES (NEW.value); END;`);
        const interrupted = engine.refresh(workspace);
        // 即使全部文件行都已写完，边与完成标记还没提交，暂停也不能把半库当作可用。
        await observeFirstCommit(engine, workspace, 0);
        engine.pause(workspace);
        const paused = engine.getStatus(workspace);
        expect(paused).toMatchObject({
          indexState: "paused", ready: false, indexing: false, fileCount: 1, lastIndexedAt: null,
          readyChannels: { fts: false, symbols: false, graph: false, vectors: false },
        });
        expect(paused.symbolCount).toBeGreaterThan(0);
        expect(classifyPromptEnhanceIndexStatus(paused)).toBe("partial");
        const stopped = readBuildMarker(db);
        expect(stopped).toMatchObject({ state: "building", generation: expect.any(String), indexedAt: null });
        // 不在 pause 与 resume 之间让出事件循环，确保两个请求都发生在旧任务退出前。
        engine.resume(workspace);
        engine.resume(workspace);
        await interrupted;
        const resumed = readBuildMarker(db);
        expect(resumed).toMatchObject({ state: "complete", generation: expect.any(String) });
        expect(resumed.generation).not.toBe(stopped.generation);
        const states = db.prepare("SELECT state FROM build_log ORDER BY rowid").all();
        expect(states.map((row) => row.state)).toEqual(["building", "building", "complete"]);
      } finally {
        db.close();
      }
      expect(engine.getStatus(workspace)).toMatchObject({
        ready: true, indexing: false, indexState: "idle", fileCount: 1,
      });
    } finally {
      await engine.dispose();
    }
  }, 30_000);

  it("preserves the previous symbol on read failure but never returns its stale literal as live text", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-file-");
    const cacheDir = await makeTempDir("zcode-ce-v3-file-cache-");
    const source = join(workspace, "probe.ts");
    const engine = createContextEngine({ cacheDir });
    try {
      await writeFile(source, "export function oldProbe() {}\n");
      await writeFile(join(workspace, "notes.md"), "# Notes\n");
      await engine.refresh(workspace);
      const { lastIndexedAt } = engine.getStatus(workspace);
      // 改变长度以绕过 mtime 快筛。临时读取失败既不是删除，也不是 grammar 降级。
      await writeFile(source, "export function replacementProbe() { return 42; }\n");
      const resolvedSource = await realpath(source);
      // chmod 在 Windows 和高权限 CI 上不能稳定制造 EACCES。
      beforeRead.set(resolvedSource, () => {
        throw Object.assign(new Error("fixture read denied"), { code: "EACCES" });
      });
      await expect(engine.applyFileChanges(workspace, ["probe.ts"])).rejects.toThrow("probe.ts");
      expect(engine.getStatus(workspace)).toMatchObject({
        fileCount: 2, lastIndexedAt, indexState: "error", lastError: expect.stringContaining("probe.ts"),
      });
      await engine.refresh(workspace);
      expect(engine.getStatus(workspace)).toMatchObject({
        ready: true, indexing: false, fileCount: 2, failedFileCount: 1, degradedFileCount: 0, truncated: false,
      });
      expect(classifyPromptEnhanceIndexStatus(engine.getStatus(workspace))).toBe("partial");
      beforeRead.delete(resolvedSource);
      const old = { workspacePath: workspace, query: "oldProbe" };
      const retained = await engine.queryContext({ ...old, mode: "symbol" });
      expect(retained.items[0]).toMatchObject({ filePath: "probe.ts", symbolName: "oldProbe" });
      const verified = await engine.queryContext({ ...old, mode: "literal" });
      expect(verified).toMatchObject({ total: 0, items: [] });

      // 用无关文件的增量不能清空失败数；只通知恢复的文件就应修复，无需再全扫。
      await writeFile(join(workspace, "notes.md"), "# Updated notes\n");
      await engine.applyFileChanges(workspace, ["notes.md"]);
      expect(engine.getStatus(workspace).failedFileCount).toBe(1);
      await engine.applyFileChanges(workspace, ["probe.ts"]);
      expect(engine.getStatus(workspace)).toMatchObject({ ready: true, fileCount: 2, failedFileCount: 0 });
      const repaired = await engine.queryContext({ workspacePath: workspace, query: "replacementProbe", mode: "symbol" });
      expect(repaired.items[0]?.symbolName).toBe("replacementProbe");
    } finally {
      await engine.dispose();
    }
  });

  it("answers literal/regex queries from a bounded scan with indexMiss when the index DB is gone", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-literal-");
    const cacheDir = await makeTempDir("zcode-ce-v3-literal-cache-");
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(
      join(workspace, "src", "probe.ts"),
      '// marker\nexport const runtimeMarker =\n  "NEEDLE_TOKEN_9931";\n',
      "utf8",
    );

    const first = createContextEngine({ cacheDir });
    try {
      await first.refresh(workspace);
      const indexed = await first.queryContext({
        workspacePath: workspace,
        query: "NEEDLE_TOKEN_9931",
        mode: "literal",
      });
      expect(indexed.items.some((item) => item.filePath === "src/probe.ts")).toBe(true);
      expect(indexed.items[0]!.matchReasons).toContain("literal");
      expect(indexed.indexMiss ?? false).toBe(false);
      const masked = await first.queryContext({
        workspacePath: workspace, mode: "literal", query: "NEEDLE_TOKEN_9931",
        dirtyOverlays: [{ filePath: "src/probe.ts", content: "" }],
      });
      expect(masked).toMatchObject({ items: [], total: 0 });

      const exact = { workspacePath: workspace, mode: "regex" as const, query: 'runtimeMarker =\\s+"NEEDLE_[A-Z]+_\\d+"' };
      const warmRegex = await first.queryContext(exact);
      expect(warmRegex.indexMiss ?? false).toBe(false);
      expect(warmRegex.items).toMatchObject([{ filePath: "src/probe.ts", startLine: 2, endLine: 3 }]);
      // 仅撤销完成凭据，保持文件与查询不变。先查询、不先读状态，才能验证查询也复核完成代。
      const db = openIndexDb(cacheDir, workspace);
      try {
        db.exec("UPDATE meta SET value='building' WHERE key='index_build_state'");
        const live = await first.queryContext(exact);
        expect(live).toMatchObject({
          indexMiss: true, total: 1,
          items: [{ filePath: "src/probe.ts", startLine: 2, endLine: 3, matchReasons: ["regex"] }],
        });
        expect(first.getStatus(workspace)).toMatchObject({ ready: false, indexing: false, fileCount: 1 });
      } finally {
        db.close();
      }
    } finally {
      await first.dispose();
    }

    // 删掉索引库，模拟「索引缺席」——literal/regex 必须仍能在磁盘上找到。
    await rm(cacheDir, { recursive: true, force: true });

    const second = createContextEngine({ cacheDir });
    // 查询会 kick 后台重建；暂停才能把「索引缺席」固定住，否则两次查询之间索引可能又长回来。
    if (isContextIndexLifecycle(second)) second.pause(workspace);
    try {
      const literal = await second.queryContext({
        workspacePath: workspace,
        query: "NEEDLE_TOKEN_9931",
        mode: "literal",
      });
      expect(literal.indexMiss).toBe(true);
      expect(literal.items.some((item) => item.filePath === "src/probe.ts")).toBe(true);
      expect(literal.items[0]!.snippet).toContain("NEEDLE_TOKEN_9931");

      const regex = await second.queryContext({
        workspacePath: workspace,
        query: "NEEDLE_[A-Z]+_\\d+",
        mode: "regex",
      });
      expect(regex.indexMiss).toBe(true);
      expect(regex.items.some((item) => item.filePath === "src/probe.ts")).toBe(true);
      expect(regex.items[0]!.matchReasons).toContain("regex");

      // dirtyOverlays 在两条路径都要生效：未保存的新内容优先于磁盘旧内容。
      const overlay = await second.queryContext({
        workspacePath: workspace,
        query: "UNSAVED_MARKER_5522",
        mode: "literal",
        dirtyOverlays: [
          {
            filePath: "src/probe.ts",
            content: 'export const runtimeMarker = "UNSAVED_MARKER_5522";\n',
          },
        ],
      });
      expect(overlay.items[0]?.isDirtyOverlay).toBe(true);
      expect(overlay.items[0]?.matchReasons).toContain("dirty_overlay");
      expect(overlay.items[0]?.snippet).toContain("UNSAVED_MARKER_5522");
    } finally {
      await second.dispose();
    }
  }, 30_000);
});
