import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createContextEngine, isContextIndexLifecycle } from "@zcode/context-engine";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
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

  it("returns immediately on cold start and indexes in the background", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-cold-");
    const cacheDir = await makeTempDir("zcode-ce-v3-cold-cache-");
    await mkdir(join(workspace, "src"), { recursive: true });
    for (let i = 0; i < 120; i += 1) {
      await writeFile(
        join(workspace, "src", `mod-${String(i).padStart(3, "0")}.ts`),
        [
          `export interface Mod${i}Payload { id: string; retry: number; }`,
          `export function mod${i}Handler(input: Mod${i}Payload): string {`,
          `  return \`${i}:\${input.id}:\${input.retry}:coldStartProbe\`;`,
          `}`,
          "",
        ].join("\n"),
        "utf8",
      );
    }

    const engine = createContextEngine({ cacheDir });
    try {
      const startedAt = performance.now();
      const cold = await engine.queryContext({
        workspacePath: workspace,
        query: "coldStartProbe",
      });
      const elapsedMs = performance.now() - startedAt;
      // M2 门禁：空库首查不允许等待建库（P95 < 1.5s，这里用单次严格上限兜底）。
      expect(elapsedMs).toBeLessThan(1_500);
      expect(cold.items).toHaveLength(0);

      const status = engine.getStatus(workspace);
      expect(status.indexing || status.ready).toBe(true);

      await engine.refresh(workspace);
      const ready = engine.getStatus(workspace);
      expect(ready.ready).toBe(true);
      expect(ready.fileCount).toBe(120);
      const warm = await engine.queryContext({
        workspacePath: workspace,
        query: "coldStartProbe",
        limit: 1,
      });
      expect(warm.items.length).toBeGreaterThan(0);
    } finally {
      await engine.dispose();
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
      expect(refs.callSites.some((site) => site.filePath === "src/caller.ts")).toBe(true);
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
      expect(refs.callSites.some((site) => site.filePath === "src/caller.ts")).toBe(true);
    } finally {
      await second.dispose();
    }
  }, 30_000);

  it("honours pause/resume through the duck-typed lifecycle without crashing old engines", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-lifecycle-");
    const cacheDir = await makeTempDir("zcode-ce-v3-lifecycle-cache-");
    await mkdir(join(workspace, "src"), { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      await writeFile(
        join(workspace, "src", `p-${i}.ts`),
        `export function pausedProbe${i}(): number {\n  return ${i};\n}\n`,
        "utf8",
      );
    }

    const engine = createContextEngine({ cacheDir });
    try {
      expect(isContextIndexLifecycle(engine)).toBe(true);
      if (!isContextIndexLifecycle(engine)) throw new Error("lifecycle methods missing");

      // 引擎还没加载该工作区就先暂停：意图必须传递给之后创建的 state。
      engine.pause(workspace);
      const cold = await engine.queryContext({ workspacePath: workspace, query: "pausedProbe1" });
      expect(cold.items).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const pausedStatus = engine.getStatus(workspace);
      expect(pausedStatus.indexState).toBe("paused");
      expect(pausedStatus.indexing).toBe(false);
      expect(pausedStatus.ready).toBe(false);

      engine.resume(workspace);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const status = engine.getStatus(workspace);
        if (status.ready) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const readyStatus = engine.getStatus(workspace);
      expect(readyStatus.ready).toBe(true);
      expect(readyStatus.fileCount).toBe(20);
      expect(readyStatus.indexState).toBe("idle");

      engine.cancel(workspace);
      expect(engine.getStatus(workspace).indexState).toBe("idle");
    } finally {
      await engine.dispose();
    }
  }, 30_000);

  it("answers literal/regex queries from a bounded scan with indexMiss when the index DB is gone", async () => {
    const workspace = await makeTempDir("zcode-ce-v3-literal-");
    const cacheDir = await makeTempDir("zcode-ce-v3-literal-cache-");
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(
      join(workspace, "src", "probe.ts"),
      'export const runtimeMarker = "NEEDLE_TOKEN_9931";\n',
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
