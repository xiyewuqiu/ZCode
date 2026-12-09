import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfigFromFile } from "vite";
import {
  createBrowserRuntimeBoundaryPlugin,
  findBuiltBrowserChunkViolations,
  isForbiddenBrowserSpecifier,
} from "../../../scripts/browser-runtime-boundary.mjs";
import { findCjsBundleInvariantViolations } from "../../../scripts/cjs-bundle-invariants.mjs";
import {
  browserRuntimeBoundaryViolations,
  checkArchitecture,
} from "../../../scripts/architecture/index.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

describe("browser runtime boundary & bundle artifact invariants", () => {
  it("desktop 与 web Vite 配置共享真实浏览器边界插件，且无 shadow alias 替身", async () => {
    const desktopRoot = resolve(REPO_ROOT, "packages/desktop");
    const webRoot = resolve(REPO_ROOT, "packages/web");

    const desktopResult = await loadConfigFromFile(
      { command: "build", mode: "production", isPreview: false, isSsrBuild: false },
      resolve(desktopRoot, "vite.config.ts"),
      desktopRoot,
      "silent",
    );
    const webResult = await loadConfigFromFile(
      { command: "build", mode: "production", isPreview: false, isSsrBuild: false },
      resolve(webRoot, "vite.config.ts"),
      webRoot,
      "silent",
    );

    expect(
      desktopResult?.config.plugins?.some((p) => p.name === "zcode:browser-runtime-boundary"),
    ).toBe(true);
    expect(
      webResult?.config.plugins?.some((p) => p.name === "zcode:browser-runtime-boundary"),
    ).toBe(true);

    const desktopViteSource = readFileSync(resolve(desktopRoot, "vite.config.ts"), "utf8");
    expect(desktopViteSource).not.toContain("shims/services-browser");
    expect(desktopViteSource).not.toContain("shims/shared-node");
    expect(desktopViteSource).not.toContain("shims/credential-security");
    expect(desktopViteSource).not.toContain("shims/node-module");
  });

  it("拦截 node:*、Node-only 子路径与构建产物泄漏签名", () => {
    expect(isForbiddenBrowserSpecifier("node:async_hooks")).toBe(true);
    expect(isForbiddenBrowserSpecifier("fs")).toBe(true);
    expect(isForbiddenBrowserSpecifier("@zcode/shared/node")).toBe(true);
    expect(isForbiddenBrowserSpecifier("@zcode/shared/credential-security")).toBe(true);
    expect(isForbiddenBrowserSpecifier("@zcode/services/node")).toBe(true);
    expect(isForbiddenBrowserSpecifier("@zcode/services")).toBe(false);
    expect(isForbiddenBrowserSpecifier("@zcode/shared")).toBe(false);

    const plugin = createBrowserRuntimeBoundaryPlugin();
    const errors: string[] = [];
    const context = {
      error(message: string) {
        errors.push(message);
        throw new Error(message);
      },
    };
    expect(() =>
      plugin.resolveId.call(context, "@zcode/shared/node", "packages/ui/src/App.tsx", {}),
    ).toThrow(/Forbidden non-browser dependency/);
    expect(errors).toHaveLength(1);

    const chunkViolations = findBuiltBrowserChunkViolations([
      {
        file: "assets/main.js",
        code: 'const x = new AsyncLocalStorage(); const y = "__vite-browser-external:node:os";',
        imports: ["node:fs"],
        dynamicImports: [],
        moduleIds: ["/repo/packages/shared/src/node.ts"],
      },
    ]);
    expect(chunkViolations.map((v) => v.rule)).toEqual([
      "forbidden-chunk-import",
      "node-only-module-bundled",
      "vite-browser-external-node-stub",
      "async-local-storage-usage",
    ]);
  });

  it("架构检查覆盖全部浏览器入口闭包，并在合成传递泄漏时 fail-closed", async () => {
    const result = await checkArchitecture({ cwd: REPO_ROOT });
    const browserLeaks = result.violations.filter((item) => item.rule === "browser-runtime-leak");
    expect(browserLeaks).toEqual([]);

    const fakeEntry = resolve(REPO_ROOT, "packages/desktop/src/renderer/src/main.tsx");
    const fakeUiLeaf = resolve(REPO_ROOT, "packages/ui/src/fakeLeaf.ts");
    const fakeSharedLeaf = resolve(REPO_ROOT, "packages/shared/src/fakeLeak.ts");
    const policy = { global: { browserRuntimeEntrypoints: ["packages/desktop/src/renderer/src/main.tsx"] } };
    const valueEdges = new Map([
      [fakeEntry, [fakeUiLeaf]],
      [fakeUiLeaf, [fakeSharedLeaf]],
      [fakeSharedLeaf, []],
    ]);
    const rawValueSpecifiers = new Map([
      [fakeEntry, ["@zcode/ui"]],
      [fakeUiLeaf, ["@zcode/shared"]],
      [fakeSharedLeaf, ["@zcode/shared/node"]],
    ]);
    const leaks = browserRuntimeBoundaryViolations(
      policy,
      valueEdges,
      rawValueSpecifiers,
      new Set([fakeEntry, fakeUiLeaf, fakeSharedLeaf]),
      REPO_ROOT,
    );
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.detail).toBe("@zcode/shared/node");
  });

  it("CJS 产物不变量扫描拦截未降级 import.meta 与空对象退化，放行安全字符串", () => {
    const badCode = [
      "var import_meta = {};",
      "const req = createRequire(import.meta.url);",
      "const req2 = createRequire(undefined);",
    ].join("\n");
    const rules = findCjsBundleInvariantViolations({ code: badCode, filePath: "bad.cjs" }).map(
      (v) => v.rule,
    );
    expect(rules).toContain("empty-import-meta-lowering");
    expect(rules).toContain("unlowered-import-meta");
    expect(rules).toContain("broken-create-require");

    const goodCode = [
      '#!/usr/bin/env node',
      'var __zcode_module_url = require("node:url").pathToFileURL(__filename).href;',
      'const parserRegexWithQuote = /\'|"/;',
      'const docNote = "createRequire(import.meta.url) var import_meta = {}";',
      "const childTemplate = `import { fileURLToPath } from 'node:url'; fileURLToPath(import.meta.url);`;",
      "const req = require('node:module').createRequire(__zcode_module_url);",
      "void parserRegexWithQuote; void docNote; void childTemplate; void req;",
    ].join("\n");
    expect(findCjsBundleInvariantViolations({ code: goodCode, filePath: "good.cjs" })).toEqual([]);
  });
});
