import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDesktopNativePackagePrunePatterns,
  findDesktopNativePackageViolations,
  parseAsarListWithPackState,
} from "../scripts/desktop-native-package-policy.mjs";
import {
  ASAR_RUNTIME_MODULE_ROOTS,
  CONTEXT_ENGINE_GRAMMAR_WASM_FILES,
  createDesktopAsarUnpackPatterns,
  isPackagedRuntimeModuleSkipped,
  shouldIncludePackagedRuntimeFile,
  verifyStagedAsarUnpackCoverage,
} from "../scripts/desktop-runtime-manifest.mjs";
import { findPackagedAsarModuleGraphViolations } from "../scripts/packaged-asar-module-graph.mjs";

describe("desktop native package policy", () => {
  it("应裁剪 Canvas、node-pty 安装机产物和所有非目标 Windows 平台 prebuild", () => {
    const patterns = createDesktopNativePackagePrunePatterns("win32-x64");

    expect(patterns).toContain("!node_modules/@napi-rs/canvas/**");
    expect(patterns).toContain("!node_modules/@napi-rs/canvas-*/**");
    expect(patterns).toContain("!node_modules/@lydell/node-pty-*/**");
    expect(patterns).toContain("!node_modules/node-pty/build/**");
    expect(patterns).toContain("!node_modules/node-pty/bin/**");
    expect(patterns).toContain("!node_modules/node-pty/prebuilds/win32-arm64/**");
    expect(patterns).not.toContain("!node_modules/node-pty/prebuilds/win32-x64/**");
  });

  it("应为 macOS/Linux 目标平台生成裁剪策略并拒绝未知平台", () => {
    for (const targetPlatformKey of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
      const patterns = createDesktopNativePackagePrunePatterns(targetPlatformKey);
      expect(patterns).toContain("!node_modules/@napi-rs/canvas/**");
      expect(patterns).toContain("!node_modules/node-pty/build/**");
      expect(patterns).not.toContain(`!node_modules/node-pty/prebuilds/${targetPlatformKey}/**`);
    }
    expect(() => createDesktopNativePackagePrunePatterns("freebsd-x64")).toThrow(
      "不支持的桌面目标平台",
    );
  });

  it("应只保留目标 macOS/Linux 架构的 @img/sharp 变体", () => {
    expect(createDesktopNativePackagePrunePatterns("darwin-arm64")).not.toContain(
      "!node_modules/@img/sharp-darwin-arm64/**",
    );
    expect(createDesktopNativePackagePrunePatterns("darwin-arm64")).toContain(
      "!node_modules/@img/sharp-darwin-x64/**",
    );
    expect(createDesktopNativePackagePrunePatterns("linux-x64")).not.toContain(
      "!node_modules/@img/sharp-linux-x64/**",
    );
    expect(createDesktopNativePackagePrunePatterns("linux-x64")).toContain(
      "!node_modules/@img/sharp-linux-arm64/**",
    );
  });

  it("应接受仅包含目标 Windows 平台且正确 unpack 的 native 资源", () => {
    const entries = parseAsarListWithPackState(
      [
        "unpack : /node_modules/node-pty/prebuilds/win32-x64/pty.node",
        "unpack : /node_modules/node-pty/prebuilds/win32-x64/winpty-agent.exe",
        "pack   : /node_modules/node-pty/package.json",
      ].join("\n"),
    );

    expect(findDesktopNativePackageViolations(entries, "win32-x64")).toEqual([]);
  });

  it("应同时拒绝跨平台包、安装机产物和仍留在 asar payload 的 native", () => {
    const entries = parseAsarListWithPackState(
      [
        "pack   : \\node_modules\\@napi-rs\\canvas-win32-x64-msvc\\skia.node",
        "unpack : /node_modules/@lydell/node-pty-linux-x64/prebuilds/linux-x64/pty.node",
        "unpack : /node_modules/node-pty/build/Release/pty.node",
        "unpack : /node_modules/node-pty/prebuilds/win32-arm64/pty.node",
        "pack   : /node_modules/node-pty/prebuilds/win32-x64/pty.node",
      ].join("\n"),
    );

    expect(findDesktopNativePackageViolations(entries, "win32-x64")).toEqual([
      expect.stringContaining("Canvas native"),
      expect.stringContaining("平台源包"),
      expect.stringContaining("安装机生成"),
      expect.stringContaining("非目标平台"),
      expect.stringContaining("packed payload"),
    ]);
  });

  it.each([
    ["win32-x64", ["sharp-win32-x64"]],
    ["win32-arm64", ["sharp-win32-arm64"]],
  ])("应只保留目标 Windows 架构的 @img/sharp 变体（%s）", (targetPlatformKey, keepVariants) => {
    const patterns = createDesktopNativePackagePrunePatterns(targetPlatformKey);

    for (const keep of keepVariants) {
      expect(patterns).not.toContain(`!node_modules/@img/${keep}/**`);
    }
    expect(patterns).toContain("!node_modules/@img/sharp-darwin-x64/**");
    expect(patterns).toContain("!node_modules/@img/sharp-linuxmusl-arm64/**");
    expect(patterns).toContain("!node_modules/@img/sharp-libvips-darwin-x64/**");
    expect(patterns).toContain("!node_modules/@img/sharp-libvips-linuxmusl-x64/**");
    expect(patterns).toContain("!node_modules/@img/sharp-libvips-linux-arm64/**");
    if (targetPlatformKey !== "win32-arm64") {
      expect(patterns).toContain("!node_modules/@img/sharp-win32-arm64/**");
    }
    if (targetPlatformKey !== "win32-x64") {
      expect(patterns).toContain("!node_modules/@img/sharp-win32-x64/**");
    }
  });

  it("应把混入包内的非目标平台 sharp 变体判为违规", () => {
    const entries = parseAsarListWithPackState(
      [
        "unpack : /node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node",
        "unpack : /node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.42.dylib",
        "unpack : /node_modules/@img/sharp-linux-x64/lib/libvips.so.42",
      ].join("\n"),
    );

    expect(findDesktopNativePackageViolations(entries, "win32-x64")).toEqual([
      expect.stringContaining("sharp-libvips-darwin-arm64"),
      expect.stringContaining("sharp-linux-x64"),
    ]);
  });

  it("目标平台的 sharp 变体不判违规且必须 unpack", () => {
    const entries = parseAsarListWithPackState(
      [
        "unpack : /node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node",
        "unpack : /node_modules/@img/sharp-win32-x64/lib/libvips-42.dll",
        "pack   : /node_modules/@img/sharp-win32-x64/package.json",
      ].join("\n"),
    );

    expect(findDesktopNativePackageViolations(entries, "win32-x64")).toEqual([]);
  });
});

it("keyring keeps only the target Windows native package and prunes other variants", () => {
  const patterns = createDesktopNativePackagePrunePatterns("win32-x64");
  expect(patterns).toContain("!node_modules/@napi-rs/keyring-win32-arm64-msvc/**");
  expect(patterns).toContain("!node_modules/@napi-rs/keyring-darwin-arm64/**");
  expect(patterns).not.toContain("!node_modules/@napi-rs/keyring-win32-x64-msvc/**");
  expect(
    findDesktopNativePackageViolations(
      [
        {
          packState: "unpack",
          path: "/node_modules/@napi-rs/keyring-win32-arm64-msvc/keyring.win32-arm64-msvc.node",
        },
      ],
      "win32-x64",
    ),
  ).toEqual([expect.stringContaining("keyring")]);
});

describe("desktop runtime manifest pruning", () => {
  it("grammar WASM 白名单应与 Context Engine languages.ts 完全同步", () => {
    const languagesSource = readFileSync(
      resolve(import.meta.dirname, "../../context-engine/src/languages.ts"),
      "utf8",
    );
    const blockMatch = /GRAMMAR_WASM_FILES[^=]*=\s*\{([\s\S]*?)\}/u.exec(languagesSource);
    const expectedWasms = Array.from(
      blockMatch?.[1]?.matchAll(/:\s*"(tree-sitter-[^"]+\.wasm)"/g) ?? [],
      (match) => match[1],
    );
    expect([...CONTEXT_ENGINE_GRAMMAR_WASM_FILES].sort()).toEqual(expectedWasms.sort());
  });

  it("仅保留必要运行时文件并排除冗余 WASM、debug、源码及重复 ESM 产物", () => {
    expect(ASAR_RUNTIME_MODULE_ROOTS).not.toContain("playwright-core");
    expect(ASAR_RUNTIME_MODULE_ROOTS).not.toContain("yauzl");

    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "@vscode/tree-sitter-wasm",
        relativePath: "wasm/tree-sitter-typescript.wasm",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "@vscode/tree-sitter-wasm",
        relativePath: "wasm/tree-sitter-cpp.wasm",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);

    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "web-tree-sitter",
        relativePath: "tree-sitter.wasm",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "web-tree-sitter",
        relativePath: "debug/tree-sitter.wasm",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);

    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "node-pty",
        relativePath: "prebuilds/win32-x64/pty.node",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "node-pty",
        relativePath: "prebuilds/win32-x64/pty.pdb",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "node-pty",
        relativePath: "src/win/pty.cc",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);

    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "@larksuiteoapi/node-sdk",
        relativePath: "lib/index.js",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "@larksuiteoapi/node-sdk",
        relativePath: "es/index.js",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);

    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "ssh2",
        relativePath: "lib/protocol/crypto/build/Release/sshcrypto.node",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "ssh2",
        relativePath: "lib/protocol/crypto/src/binding.cc",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "ssh2",
        relativePath: "lib/protocol/crypto/binding.gyp",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "ssh2",
        relativePath: "lib/protocol/crypto.js",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "ssh2",
        relativePath: "util/pagent.exe",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);

    expect(
      isPackagedRuntimeModuleSkipped({
        moduleName: "@napi-rs/keyring-darwin-arm64",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      isPackagedRuntimeModuleSkipped({
        moduleName: "@napi-rs/keyring-win32-x64-msvc",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);
    expect(
      findDesktopNativePackageViolations(
        parseAsarListWithPackState(
          [
            "pack   : /node_modules/web-tree-sitter/tree-sitter.wasm",
            "unpack : /node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm",
          ].join("\n"),
        ),
        "win32-x64",
      ),
    ).toEqual([expect.stringContaining("packed payload")]);

    expect(
      isPackagedRuntimeModuleSkipped({
        moduleName: "cpu-features",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);

    // 回归场景：PRUNED_DIRECTORY_RE 只能裁顶层非运行时目录，不能误杀 yaml/dist/doc/directives.js 等代码目录。
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "yaml",
        relativePath: "dist/doc/directives.js",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "yaml",
        relativePath: "browser/dist/doc/Document.js",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "yaml",
        relativePath: "docs/index.html",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(false);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "yaml",
        relativePath: "lib/doc/internal.js",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
  });

  it("beforePack 的 asarUnpack 前置检查必须捕获源路径不包含 node_modules 的配置错位", () => {
    const fakeDesktopRoot = mkdtempSync(resolve(tmpdir(), "zcode-unpack-coverage-"));
    try {
      const validStagedDir = resolve(fakeDesktopRoot, ".packaged-staging/node_modules");
      mkdirSync(resolve(validStagedDir, "node-pty/prebuilds/win32-x64"), { recursive: true });
      mkdirSync(resolve(validStagedDir, "@vscode/tree-sitter-wasm/wasm"), { recursive: true });
      mkdirSync(resolve(validStagedDir, "ssh2/util"), { recursive: true });
      writeFileSync(resolve(validStagedDir, "node-pty/prebuilds/win32-x64/pty.node"), "x");
      writeFileSync(resolve(validStagedDir, "node-pty/prebuilds/win32-x64/winpty-agent.exe"), "x");
      writeFileSync(
        resolve(validStagedDir, "@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm"),
        "x",
      );
      writeFileSync(resolve(validStagedDir, "ssh2/util/pageant.exe"), "x");

      const patterns = createDesktopAsarUnpackPatterns("win32-x64");
      expect(() =>
        verifyStagedAsarUnpackCoverage({
          stagedNodeModulesDir: validStagedDir,
          desktopPackageRoot: fakeDesktopRoot,
          patterns,
          targetPlatformKey: "win32-x64",
        }),
      ).not.toThrow();

      // 回归场景：若 staging 目录不带 `node_modules` 段，或 asarUnpack 写裸 `node_modules/...`，
      // app-builder-lib 按源路径过滤时会全部漏掉。
      expect(() =>
        verifyStagedAsarUnpackCoverage({
          stagedNodeModulesDir: validStagedDir,
          desktopPackageRoot: fakeDesktopRoot,
          patterns: ["node_modules/node-pty/prebuilds/win32-x64/**"],
          targetPlatformKey: "win32-x64",
        }),
      ).toThrow(/missed by electron-builder asarUnpack/i);

      const brokenStagedDir = resolve(fakeDesktopRoot, ".packaged-node-modules");
      mkdirSync(resolve(brokenStagedDir, "node-pty/prebuilds/win32-x64"), { recursive: true });
      writeFileSync(resolve(brokenStagedDir, "node-pty/prebuilds/win32-x64/pty.node"), "x");
      expect(() =>
        verifyStagedAsarUnpackCoverage({
          stagedNodeModulesDir: brokenStagedDir,
          desktopPackageRoot: fakeDesktopRoot,
          patterns,
          targetPlatformKey: "win32-x64",
        }),
      ).toThrow(/missed by electron-builder asarUnpack/i);
    } finally {
      rmSync(fakeDesktopRoot, { force: true, recursive: true });
    }
  });

  it("app.asar 可达模块图校验应拦截缺失子模块并放行 try/catch 可选回退", () => {
    const fakeAsarRoot = mkdtempSync(resolve(tmpdir(), "zcode-asar-graph-test-"));
    try {
      mkdirSync(resolve(fakeAsarRoot, "out/main"), { recursive: true });
      mkdirSync(resolve(fakeAsarRoot, "node_modules/yaml/dist/compose"), { recursive: true });
      mkdirSync(resolve(fakeAsarRoot, "node_modules/yaml/dist/doc"), { recursive: true });

      writeFileSync(
        resolve(fakeAsarRoot, "package.json"),
        JSON.stringify({ name: "fake-app", type: "module", main: "out/main/index.js" }),
      );
      writeFileSync(
        resolve(fakeAsarRoot, "out/main/index.js"),
        'import { parse } from "yaml";\ntry { require("./optional-missing.cjs"); } catch {}\nconsole.log(parse);\n',
      );
      writeFileSync(
        resolve(fakeAsarRoot, "node_modules/yaml/package.json"),
        JSON.stringify({ name: "yaml", main: "./dist/index.js" }),
      );
      writeFileSync(
        resolve(fakeAsarRoot, "node_modules/yaml/dist/index.js"),
        'const composer = require("./compose/composer.js");\nmodule.exports = { parse: composer };\n',
      );
      writeFileSync(
        resolve(fakeAsarRoot, "node_modules/yaml/dist/compose/composer.js"),
        'const directives = require("../doc/directives.js");\nmodule.exports = directives;\n',
      );
      writeFileSync(
        resolve(fakeAsarRoot, "node_modules/yaml/dist/doc/directives.js"),
        "module.exports = {};\n",
      );

      expect(
        findPackagedAsarModuleGraphViolations({
          extractedAsarDir: fakeAsarRoot,
          requiredModules: ["yaml"],
        }).violations,
      ).toEqual([]);

      rmSync(resolve(fakeAsarRoot, "node_modules/yaml/dist/doc/directives.js"));
      const broken = findPackagedAsarModuleGraphViolations({
        extractedAsarDir: fakeAsarRoot,
        requiredModules: ["yaml"],
      });
      expect(broken.violations).toEqual([
        expect.stringContaining('node_modules/yaml/dist/compose/composer.js -> "../doc/directives.js"'),
      ]);
    } finally {
      rmSync(fakeAsarRoot, { force: true, recursive: true });
    }
  });
});
