import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { createPackageWithOptions, listPackage } from "@electron/asar";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import {
  GRAMMAR_WASM_FILES,
  LANGUAGE_REGISTRY,
  type ContextIndexStatus,
  type ContextQueryResult,
} from "../../context-engine/src/index.js";
import {
  createDesktopNativePackagePrunePatterns,
  findDesktopNativePackageViolations,
  parseAsarListWithPackState,
} from "../scripts/desktop-native-package-policy.mjs";
import {
  ASAR_RUNTIME_MODULE_ROOTS,
  DESKTOP_RUNTIME_ENTRY_FILES,
  CONTEXT_ENGINE_GRAMMAR_WASM_FILES,
  CONTEXT_ENGINE_VENDORED_WASM_FILES,
  createDesktopAsarUnpackPatterns,
  isPackagedRuntimeModuleSkipped,
  shouldIncludePackagedRuntimeFile,
  stagePrunedRuntimePackage,
  verifyDesktopRuntimeEntries,
  verifyAsarContextEngineAssets,
  verifyStagedAsarUnpackCoverage,
} from "../scripts/desktop-runtime-manifest.mjs";
import { findPackagedAsarModuleGraphViolations } from "../scripts/packaged-asar-module-graph.mjs";
import { collectPlatformPreflightProblems, verifyDesktopNativeTools } from "../scripts/platform-package-assets.mjs";
import { writePlatformUpdateMetadata } from "../scripts/platform-update-metadata.mjs";
import { resolveTargetPlatform } from "../scripts/target-platform.mjs";
import { verifyAgentRuntimeAssets } from "../scripts/stage-agent-bundle.mjs";
import { keyringPlatformPackage } from "../../../scripts/stage-credential-keyring.mjs";
import { resolveTargetNodePtyPackageRoot } from "../scripts/node-pty-package-assets.mjs";
import { createAppAsarPackArgs } from "../scripts/app-asar-repack.mjs";
import { nodePtyTargetFiles, verifyTuiRuntimeAssets } from "../../../apps/zcode-cli/packages/cli/scripts/terminal-runtime-assets.mjs";
import { stageRelease } from "../../zcode-server-cli/src/packaging/stage.js";
import {
  CONTEXT_ENGINE_RUNTIME_FILES,
  CONTEXT_ENGINE_VENDORED_WASM_PACKAGE,
  collectSeaContextEngineAssets,
  stageContextEngineAssets,
  verifyContextEngineAssets,
} from "../../../scripts/context-engine-assets.mjs";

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

describe("packaged worker and terminal entrypoints", () => {
  it("入口必须匹配 tsup 和 Main 的扁平沙箱 preload 与实际读取的资源", () => {
    expect(DESKTOP_RUNTIME_ENTRY_FILES).toEqual(expect.arrayContaining([
      "out/preload/pluginSandbox.cjs",
      "out/plugin-sandbox/plugin-sandbox-alias.js",
      "out/plugin-sandbox/gen-ui.js",
      "out/main/assets/playwright-injected-script-source.js",
      "out/renderer/index.html",
    ]));
    expect(DESKTOP_RUNTIME_ENTRY_FILES).not.toContain("out/preload/pluginSandbox/index.cjs");
  });

  it.each(["win32-x64", "win32-arm64", "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64"])(
    "%s 不能用空包目录、packed 记录或旧 sidecar 代替 keyring 绑定", async (key) => {
      const root = await mkdtemp(resolve(tmpdir(), "zcode-keyring-"));
      try {
        const pkg = `node_modules/${keyringPlatformPackage(key)}`;
        const binding = `${pkg}/keyring.${key}${key.startsWith("linux-") ? "-gnu" : key.startsWith("win32-") ? "-msvc" : ""}.node`;
        const unpacked = [binding, ...nodePtyTargetFiles(key).map((file: string) => `node_modules/node-pty/${file}`)];
        for (const file of unpacked) {
          await mkdir(dirname(resolve(root, file)), { recursive: true });
          await writeFile(resolve(root, file), "fixture");
        }
        const entries = [
          ...[...DESKTOP_RUNTIME_ENTRY_FILES, `${pkg}/package.json`].map((file) => ({ path: `/${file}`, packState: "pack" })),
          ...unpacked.map((file) => ({ path: `/${file}`, packState: "unpack" })),
        ];
        await verifyDesktopRuntimeEntries(entries, root, key);
        for (const missing of [`${pkg}/package.json`, binding]) {
          await expect(verifyDesktopRuntimeEntries(entries.filter(({ path }) => path !== `/${missing}`), root, key))
            .rejects.toThrow(missing);
        }
        await expect(verifyDesktopRuntimeEntries(entries.map((entry) =>
          entry.path === `/${binding}` ? { ...entry, packState: "pack" } : entry), root, key)).rejects.toThrow(binding);
        await writeFile(resolve(root, binding), "");
        await expect(verifyDesktopRuntimeEntries(entries, root, key)).rejects.toThrow(binding);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("Linux 首次打包和重打包都要解包版本化共享库", async () => {
    const root = await mkdtemp(resolve(tmpdir(), ".zcode-linux-libs-"));
    try {
      const sourceDir = resolve(root, ".packaged-staging/linux-x64");
      const destinationPath = resolve(root, "app.asar");
      const libraries = ["libvips.so", "libvips-cpp.so.8.17.3"];
      await mkdir(resolve(sourceDir, "node_modules/native"), { recursive: true });
      for (const name of libraries) await writeFile(resolve(sourceDir, "node_modules/native", name), "fixture");
      verifyStagedAsarUnpackCoverage({
        stagedNodeModulesDir: resolve(sourceDir, "node_modules"), desktopPackageRoot: root,
        targetPlatformKey: "linux-x64", patterns: createDesktopAsarUnpackPatterns("linux-x64"),
      });
      const args = createAppAsarPackArgs({ sourceDir, destinationPath, targetPlatformKey: "linux-x64" });
      await createPackageWithOptions(sourceDir, destinationPath, { unpack: args[args.indexOf("--unpack") + 1] });
      const entries = parseAsarListWithPackState(listPackage(destinationPath, { isPack: true }).join("\n"));
      for (const name of libraries) expect(entries).toContainEqual({ path: `/node_modules/native/${name}`, packState: "unpack" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("未签名 Windows 也必须有 runtime host；发行 Agent 不接受缺失的 node-repl-host", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "zcode-tools-"));
    try {
      const target = resolveTargetPlatform({ os: "win32", arch: "arm64" });
      await expect(verifyDesktopNativeTools(root, target)).rejects.toThrow("zcode-runtime-host.exe");
      await mkdir(resolve(root, "runtime-host"));
      await writeFile(resolve(root, "runtime-host/zcode-runtime-host.exe"), "invalid");
      await expect(verifyDesktopNativeTools(root, target)).rejects.toThrow("PE");
      await writeFile(resolve(root, ".node-bundle-meta.json"), JSON.stringify({
        runtime: "electron-node", entry: "zcode.cjs", platform: target.key,
      }));
      await expect(verifyAgentRuntimeAssets(root, target.key)).rejects.toThrow("node-repl-host");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each(["linux-x64", "linux-arm64"])("%s 从同一平台包暂存 PTY，静态图仍检查 Unix 分支", async (key) => {
    const root = await mkdtemp(resolve(tmpdir(), "zcode pty "));
    try {
      const sourceModulePath = resolveTargetNodePtyPackageRoot({
        desktopPackageRoot: resolve(import.meta.dirname, ".."), targetPlatform: { os: "linux", key },
      });
      const targetModulePath = resolve(root, "node_modules/node-pty");
      stagePrunedRuntimePackage({ moduleName: "node-pty", sourceModulePath, targetModulePath, targetPlatformKey: key });
      const pkg = JSON.parse(await readFile(resolve(targetModulePath, "package.json"), "utf8"));
      expect(pkg.name).toBe(`@lydell/node-pty-${key}`);
      expect(await readFile(resolve(targetModulePath, `prebuilds/${key}/pty.node`))).toEqual(
        await readFile(resolve(sourceModulePath, `prebuilds/${key}/pty.node`)),
      );
      await writeFile(resolve(root, "package.json"), "{}");
      const graph = () => findPackagedAsarModuleGraphViolations({
        extractedAsarDir: root, requiredModules: ["node-pty"], targetPlatformKey: key,
      }).violations;
      expect(graph()).toEqual([]);
      await rm(resolve(targetModulePath, "lib/unixTerminal.js"));
      expect(graph()).toContainEqual(expect.stringContaining("./unixTerminal"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Windows 重打包后仍需真正解包 ConPTY Worker，残留文件不能代替归档记录", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "zcode worker "));
    try {
      const key = "win32-arm64";
      const sourceModulePath = resolveTargetNodePtyPackageRoot({
        desktopPackageRoot: resolve(import.meta.dirname, ".."), targetPlatform: { os: "win32", key },
      });
      const sourceDir = resolve(root, "stage");
      const destinationPath = resolve(root, "app.asar");
      const unpacked = `${destinationPath}.unpacked`;
      stagePrunedRuntimePackage({
        moduleName: "node-pty", sourceModulePath, targetModulePath: resolve(sourceDir, "node_modules/node-pty"), targetPlatformKey: key,
      });
      for (const relativePath of DESKTOP_RUNTIME_ENTRY_FILES) {
        const file = resolve(sourceDir, relativePath);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, "export {};");
      }
      const bindingDir = resolve(sourceDir, "node_modules/@napi-rs/keyring-win32-arm64-msvc");
      await mkdir(bindingDir, { recursive: true });
      await writeFile(resolve(bindingDir, "package.json"), '{"main":"keyring.win32-arm64-msvc.node"}');
      await writeFile(resolve(bindingDir, "keyring.win32-arm64-msvc.node"), "fixture");
      const args = createAppAsarPackArgs({ sourceDir, destinationPath, targetPlatformKey: key });
      await createPackageWithOptions(sourceDir, destinationPath, {
        unpack: args[args.indexOf("--unpack") + 1], unpackDir: args[args.indexOf("--unpack-dir") + 1],
      });
      const entries: { path: string; packState: string }[] = parseAsarListWithPackState(
        listPackage(destinationPath, { isPack: true }).join("\n"),
      );
      await verifyDesktopRuntimeEntries(entries, unpacked, key);
      for (const name of ["windowsConoutConnection.js", "windowsPtyAgent.js"]) {
        const file = `lib/${name}`;
        await expect(readFile(resolve(unpacked, "node_modules/node-pty", file), "utf8")).resolves.toContain("app.asar.unpacked");
        await expect(readFile(resolve(sourceModulePath, file), "utf8")).resolves.not.toContain("app.asar.unpacked");
      }
      for (const relativePath of DESKTOP_RUNTIME_ENTRY_FILES) {
        await expect(
          verifyDesktopRuntimeEntries(
            entries.filter((entry) => entry.path !== `/${relativePath}`),
            unpacked,
            key,
          ),
        ).rejects.toThrow(relativePath);
      }
      for (const name of ["/host/index.js", "/storageScanWorker.js", "/conoutSocketWorker.js", "/conpty_console_list.node"]) {
        await expect(
          verifyDesktopRuntimeEntries(entries.filter((e) => !e.path.endsWith(name)), unpacked, key),
        ).rejects.toThrow(name);
      }
      await rm(resolve(unpacked, "node_modules/node-pty/lib/worker/conoutSocketWorker.js"));
      await expect(verifyDesktopRuntimeEntries(entries, unpacked, key)).rejects.toThrow("conoutSocketWorker.js");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("非 Windows preflight 必须逐项检查中央 runtime/worker 入口，不能只检查 bootstrap", () => {
    const root = mkdtempSync(resolve(tmpdir(), "zcode-platform-preflight-"));
    try {
      const producer = resolve(root, "node_modules/@zcode/zcode-cua");
      mkdirSync(producer, { recursive: true });
      writeFileSync(resolve(producer, "package.json"), JSON.stringify({ dependencies: { sharp: "*" } }));
      const problems = collectPlatformPreflightProblems({
        targetPlatform: { os: "darwin", arch: "x64", key: "darwin-x64" },
        desktopPackageRoot: root,
        hostPlatform: "darwin",
        hostArch: "x64",
        formats: "dir",
        env: {},
        commandExists: () => true,
      });
      for (const plugin of ["node-repl-host", "browser-use-plugin", "zcode-cua-plugin"]) {
        expect(problems).toContainEqual(expect.stringContaining(`packages/${plugin}: missing sharp`));
      }
      for (const relativePath of DESKTOP_RUNTIME_ENTRY_FILES) {
        expect(problems).toContainEqual(expect.stringContaining(resolve(root, relativePath)));
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(["win-x64", "win-arm64", "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64"])(
    "%s 的 TUI 必须有解析 Worker 和对应架构的 FFI，不执行跨平台二进制", async (target) => {
      const key = target.replace(/^win-/, "win32-");
      const files = new Set<string>();
      const fixture = resolve(import.meta.dirname, "../package.json");
      await verifyTuiRuntimeAssets(target, (path: string) => { files.add(path); return fixture; });
      const extension = key.startsWith("linux-") ? ".glibc.node" : ".node";
      for (const path of [
        "node_modules/@zcode/tui/dist/index.js",
        "node_modules/@mbears/opentui-core/parser.worker.js",
        "node_modules/node-gyp-build/node-gyp-build.js",
        `node_modules/@mbears/opentui-core-${key}/${key.startsWith("win32-") ? "opentui.dll" : key.startsWith("darwin-") ? "libopentui.dylib" : "libopentui.so"}`,
        `node_modules/koffi/build/koffi/${key.replace("-", "_")}/koffi.node`,
        `node_modules/unsafe-pointer/prebuilds/${key}/unsafe-pointer${extension}`,
      ]) {
        expect(files.has(path)).toBe(true);
        await expect(verifyTuiRuntimeAssets(target, (file: string) => file === path ? undefined : fixture)).rejects.toThrow(path);
      }
    },
  );

  it("Server 隐藏的 node-repl-host 必须加入组件路径，不能只复制有 -plugin 后缀的包", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "zcode server "));
    try {
      const host = "packages/node-repl-host";
      const entry = `${host}/dist/mcp/server.js`;
      const pointer = "node_modules/unsafe-pointer/prebuilds";
      const native = `${pointer}/linux-x64/unsafe-pointer.glibc.node`;
      for (const file of ["server-cli.js", "server-core.js", "zcode.cjs", "node", "node_modules/unsafe-pointer/package.json",
        native, `${pointer}/linux-arm64/unsafe-pointer.glibc.node`, `${pointer}/linux-x64/unsafe-pointer.musl.node`,
        `${host}/package.json`, `${host}/.zcode-plugin/plugin.json`, entry,
        ...["SKILL.md", "patterns.md", "examples.md"].map((name) => `bundled/skills/dynamic-workflows/${name}`)]) {
        await mkdir(dirname(resolve(root, file)), { recursive: true });
        await writeFile(resolve(root, file), file === "server-cli.js" ? 'import "unsafe-pointer";' : "{}");
      }
      const options = {
        target: "linux-x64" as const, appVersion: "test", distDir: root, outputDir: resolve(root, "release"),
        workspaceNodeModulesDir: resolve(root, "node_modules"), agentBundlePath: resolve(root, "zcode.cjs"),
        nodeBinaryPath: resolve(root, "node"), officialPluginsDir: resolve(root, "packages"), bundledSkillsDir: resolve(root, "bundled"),
        notices: { thirdParty: "test", node: "test", nodeSource: "{}" }, archive: false, componentArchives: false,
      };
      const { releaseDir } = await stageRelease(options);
      const manifest = JSON.parse(await readFile(resolve(releaseDir, "manifest.json"), "utf8"));
      expect(manifest.plugins).not.toContain("node-repl-host");
      expect(manifest.components).toContainEqual(expect.objectContaining({
        id: "official-plugins", paths: expect.arrayContaining([`runtime/${host}`]),
      }));
      await expect(readFile(resolve(releaseDir, "runtime", entry), "utf8")).resolves.toBe("{}");
      await expect(readdir(resolve(releaseDir, "runtime", pointer))).resolves.toEqual(["linux-x64"]);
      await expect(readdir(dirname(resolve(releaseDir, "runtime", native)))).resolves.toEqual([basename(native)]);
      await rm(resolve(root, entry));
      await expect(stageRelease(options)).rejects.toThrow("dist/mcp/server.js");
      await rm(resolve(root, host), { recursive: true });
      await expect(stageRelease({ ...options, requireNodeReplHost: true })).rejects.toThrow("node-repl-host");
      await writeFile(options.agentBundlePath, "");
      await expect(stageRelease(options)).rejects.toThrow("zcode.cjs");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("desktop package artifact admission", () => {
  it("Linux 只认本轮 builder 返回的目标名，不把 x86_64/amd64 或旧包认作 x64 产物", async () => {
    vi.stubEnv("ZCODE_TARGET_OS", "linux");
    vi.stubEnv("ZCODE_TARGET_ARCH", "x64");
    vi.stubEnv("ZCODE_PACKAGE_FORMATS", "AppImage,deb");
    vi.stubEnv("ZCODE_ENV", "production");
    vi.stubEnv("ZCODE_PREVIEW_IDENTITY", "0");
    try {
      const { default: config } = await import("../electron-builder.config.js");
      expect(config.publish).toBeNull();
      expect(config.linux.artifactName).toBe("${productName}-${version}-linux-x64.${ext}");
      await expect(config.beforePack({ electronPlatformName: "linux", arch: 3 })).rejects.toThrow("linux-arm64");
      const outDir = resolve(tmpdir(), "zcode dist");
      const base = `ZCode-${config.extraMetadata.version}-linux-`;
      const image = resolve(outDir, `${base}x64.AppImage`);
      const deb = resolve(outDir, `${base}x64.deb`);
      await expect(config.afterAllArtifactBuild({ outDir, artifactPaths: [image, deb] })).resolves.toEqual([]);
      for (const other of [resolve(outDir, `${base}amd64.deb`), resolve(outDir, "old", basename(deb))]) {
        await expect(config.afterAllArtifactBuild({ outDir, artifactPaths: [image, other] })).rejects.toThrow(basename(deb));
      }
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it.each([
    ["darwin", "mac", "zip", "dmg"],
    ["linux", "linux", "AppImage", "deb"],
  ])("%s 的本地清单只收非空文件，dir 或失败时不残留可更新信号", async (os, label, primary, other) => {
    const distDir = await mkdtemp(resolve(tmpdir(), "zcode dist "));
    try {
      const options = { os, distDir, arch: "arm64", productName: "ZCode Preview", version: "1.0.0", envSuffix: "_TEST" };
      const base = `ZCode Preview-1.0.0-${label}-arm64_TEST`;
      const primaryPath = resolve(distDir, `${base}.${primary}`);
      const secondaryPath = resolve(distDir, `${base}.${other}`);
      const metadata = resolve(distDir, `latest-${label}.yml`);
      const unrelated = resolve(distDir, "latest.yml");
      await writeFile(unrelated, "untouched");
      await writeFile(primaryPath, "primary");
      await writeFile(secondaryPath, "other");
      const write = () => writePlatformUpdateMetadata({ ...options, formats: [other, primary, "dir"] });
      const result = await write();
      expect(result.artifacts.map(({ fileName }: { fileName: string }) => fileName))
        .toEqual([`${base}.${primary}`, `${base}.${other}`]);
      expect(await readFile(metadata, "utf8")).toContain(`path: '${base}.${primary}'`);
      await writePlatformUpdateMetadata({ ...options, formats: ["dir"] });
      await expect(readFile(metadata)).rejects.toMatchObject({ code: "ENOENT" });
      await writeFile(metadata, "stale");
      await writeFile(secondaryPath, "");
      await expect(write()).rejects.toThrow(basename(secondaryPath));
      await expect(readFile(metadata)).rejects.toMatchObject({ code: "ENOENT" });
      await rm(secondaryPath);
      await mkdir(secondaryPath);
      await expect(write()).rejects.toThrow(basename(secondaryPath));
      await expect(readFile(unrelated, "utf8")).resolves.toBe("untouched");
    } finally {
      await rm(distDir, { recursive: true, force: true });
    }
  });
});

const contextEngineRoot = resolve(import.meta.dirname, "../../context-engine");
const stagedExamples = [
  { filePath: "sample.ts", symbolName: "StageTypeScript", kind: "class", source: "export class StageTypeScript {}" },
  // 检索词不能出现在扩展名或其他样本中，否则仅索引路径的坏 FTS 也能命中。
  { filePath: "sample.dart", symbolName: "QuasarLattice", kind: "class", source: "class QuasarLattice {}" },
  { filePath: "sample.kt", symbolName: "StageKotlin", kind: "class", source: "class StageKotlin {}" },
  { filePath: "sample.swift", symbolName: "StageSwift", kind: "class", source: "class StageSwift {}" },
  { filePath: "sample.scala", symbolName: "StageScala", kind: "class", source: "class StageScala {}" },
  { filePath: "sample.lua", symbolName: "stageLuaFunction", kind: "function", source: "function stageLuaFunction() end" },
];

// 打包探针契约（code-index-v3 §2.7、§6.1）：完整、Dart 缺件、Dart 错件各用一个冷进程；
// 每轮在同一内存索引中解析六种语言与 Markdown，再逐一检索。限制编译并发，不拆库或复用上轮结果。
async function prepareStagedProbe(root: string) {
  const workspace = resolve(root, "workspace");
  await mkdir(workspace);
  for (const { filePath, source } of stagedExamples) {
    await writeFile(resolve(workspace, filePath), `${source}\n`);
  }
  // Markdown 原本就走文本切片，不能计入 grammar 降级数。
  await writeFile(resolve(workspace, "notes.md"), "Plain documentation.\n");
  const entryFile = resolve(root, "probe.mjs");
  await build({
    stdin: {
      resolveDir: contextEngineRoot,
      contents: `
        import { resolve } from "node:path";
        import { createContextEngine } from "./src/index.ts";
        const workspacePath = resolve("workspace");
        const warnings = [];
        // execFile 失败时会附带 stderr，原生崩溃也能定位到最后进入的阶段；stdout 只传结果。
        const phase = (name) => process.stderr.write(
          "[staged-parser:" + process.argv[2] + "] " + name + " maxRSS=" + process.resourceUsage().maxRSS + " KiB\\n",
        );
        // 修复原因（2026-12-28）：引擎默认可并发处理六个文件，链接队列和解析器池都在 grammar 编译之后。
        // 探针只验发行资产，串行冷加载，避免六种 grammar 的编译工作集叠加。
        const engine = createContextEngine({
          concurrency: 1,
          logger: { debug() {}, warn(message) { warnings.push(message); } },
        });
        try {
          phase("refresh");
          await engine.refresh(workspacePath);
          const results = {};
          for (const query of ${JSON.stringify(stagedExamples.map(({ symbolName }) => symbolName))}) {
            phase("query " + query);
            results[query] = await engine.queryContext({ workspacePath, query });
          }
          process.stdout.write(JSON.stringify({ status: engine.getStatus(workspacePath), results, warnings }));
        } finally {
          phase("dispose");
          await engine.dispose();
        }
      `,
    },
    outfile: entryFile,
    bundle: true,
    platform: "node",
    format: "esm",
    // JS 绑定也必须从发布目录加载；其余依赖随入口打包，不复制引擎源码或开发态 wasm 目录。
    external: ["web-tree-sitter"],
    banner: { js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' },
  });
  return entryFile;
}

async function expectStagedIndex(entryFile: string, dartAsset: "intact" | "missing" | "swapped") {
  // 每个状态用独立进程和空内存库，防止上轮解析成功的 grammar Promise 或旧符号代答。
  const dartDegraded = dartAsset !== "intact";
  const cwd = dirname(entryFile);
  // 修复原因（2026-12-28）：Node 24 的探针报过 Zone OOM，原生栈未指明具体 grammar。
  // 串行加载仍允许后台优化大函数（如 Swift 的深嵌套分支）。仅此子进程用 Liftoff 基线编译，
  // 保留真实 WASM 编译、链接和执行，不让额外的优化编译占用验收资源。
  const args = ["--no-global-search-paths", "--liftoff-only", entryFile, dartAsset];
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    cwd,
    env: { ...process.env, NODE_OPTIONS: "", GIT_CEILING_DIRECTORIES: cwd },
    timeout: 10_000,
  });
  const { status, results, warnings } = JSON.parse(stdout) as {
    status: ContextIndexStatus;
    results: Record<string, ContextQueryResult>;
    warnings: string[];
  };
  expect(status, warnings.join("\n")).toMatchObject({
    ready: true,
    indexState: "idle",
    fileCount: stagedExamples.length + 1,
    failedFileCount: 0,
    degradedFileCount: dartDegraded ? 1 : 0,
    symbolCount: stagedExamples.length - (dartDegraded ? 1 : 0),
  });
  for (const { filePath, symbolName, kind, source } of stagedExamples) {
    const result = results[symbolName]!;
    expect(result.indexMiss).not.toBe(true);
    const hit = result.items.find((item) => item.filePath === filePath);
    expect(hit?.snippet, filePath).toContain(source);
    if (dartDegraded && filePath === "sample.dart") {
      expect(warnings).toContainEqual(expect.stringContaining(GRAMMAR_WASM_FILES.dart));
      expect(hit?.symbolName).toBeUndefined();
      expect(hit?.matchReasons).not.toContain("symbol_exact");
      expect(hit?.matchReasons).toContain("fts_bm25");
    } else {
      expect(hit).toMatchObject({ symbolName, kind, matchReasons: expect.arrayContaining(["symbol_exact"]) });
    }
  }
}

describe("desktop runtime manifest pruning", () => {
  it("grammar WASM 白名单应按来源与 Context Engine 注册表完全同步", () => {
    // §2.7：映射已由注册表派生，匹配旧对象字面量会读到空表。按实际加载路径分组，C/C++ 只发一份。
    const vscode = new Set<string>();
    const vendored = new Set<string>();
    expect(GRAMMAR_WASM_FILES.c).toBe("tree-sitter-cpp.wasm");
    expect(GRAMMAR_WASM_FILES.cpp).toBe(GRAMMAR_WASM_FILES.c);
    for (const { tier, grammarWasmFile } of LANGUAGE_REGISTRY) {
      (tier === 3 ? vendored : vscode).add(grammarWasmFile);
    }
    expect([...CONTEXT_ENGINE_GRAMMAR_WASM_FILES].sort()).toEqual([...vscode].sort());
    expect([...CONTEXT_ENGINE_VENDORED_WASM_FILES].sort()).toEqual([...vendored].sort());
  });

  it("每个注册语言的 grammar 必须落在声明的来源包，并接入 asarUnpack 清单", () => {
    for (const definition of LANGUAGE_REGISTRY) {
      const packageName = definition.tier === 3
        ? CONTEXT_ENGINE_VENDORED_WASM_PACKAGE
        : "@vscode/tree-sitter-wasm";
      const relativePath = packageName === CONTEXT_ENGINE_VENDORED_WASM_PACKAGE
        ? definition.grammarWasmFile
        : `wasm/${definition.grammarWasmFile}`;
      expect(
        CONTEXT_ENGINE_RUNTIME_FILES[packageName],
        `${definition.id} 的 grammar 来源包或路径未进入发行清单`,
      ).toContain(relativePath);
    }

    const patterns = createDesktopAsarUnpackPatterns("win32-x64");
    expect(patterns).toContain("**/node_modules/@vscode/tree-sitter-wasm/wasm/*.wasm");
    expect(patterns).toContain("**/node_modules/@zcode/context-engine-wasm/*.wasm");
    expect(patterns).toContain("**/node_modules/web-tree-sitter/**/*.wasm");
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
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "@zcode/context-engine-wasm",
        relativePath: "tree-sitter-dart.wasm",
        targetPlatformKey: "win32-x64",
      }),
    ).toBe(true);
    expect(
      shouldIncludePackagedRuntimeFile({
        moduleName: "@vscode/tree-sitter-wasm",
        relativePath: "wasm/tree-sitter-css.wasm",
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

  it("桌面 staging 与 SEA 入口共用资产清单，校验缺件和哈希漂移而不是只看目录", async () => {
    const fakeStagingRoot = await mkdtemp(resolve(await realpath(tmpdir()), "zcode-context-assets-"));
    const packageDir = resolve(fakeStagingRoot, ".packaged-staging/win32-x64");
    const stagedNodeModules = resolve(packageDir, "node_modules");
    try {
      const staged = await stageContextEngineAssets({
        contextEngineRoot,
        nodeModulesDir: stagedNodeModules,
        stripSourcemaps: (source) => source,
      });
      expect(staged.map(({ moduleName }) => moduleName)).toEqual(
        Object.keys(CONTEXT_ENGINE_RUNTIME_FILES),
      );
      await verifyContextEngineAssets(stagedNodeModules, { wasmOnly: true });
      verifyStagedAsarUnpackCoverage({
        stagedNodeModulesDir: stagedNodeModules,
        desktopPackageRoot: fakeStagingRoot,
        patterns: createDesktopAsarUnpackPatterns("win32-x64"),
        targetPlatformKey: "win32-x64",
      });

      // 预期字节从引擎声明的依赖和包内原件独立读取，不拿 SEA 清单与它自己对拍。
      const fromEngine = createRequire(resolve(contextEngineRoot, "package.json"));
      const sources: Record<string, string> = {
        "web-tree-sitter": dirname(fromEngine.resolve("web-tree-sitter/tree-sitter.wasm")),
        "@vscode/tree-sitter-wasm": dirname(fromEngine.resolve("@vscode/tree-sitter-wasm/package.json")),
        [CONTEXT_ENGINE_VENDORED_WASM_PACKAGE]: resolve(contextEngineRoot, "wasm"),
      };
      const seaAssets = await collectSeaContextEngineAssets(contextEngineRoot);
      const expectedSeaKeys = new Set(["context-engine/wasm/tree-sitter.wasm"]);
      for (const { grammarWasmFile } of LANGUAGE_REGISTRY) {
        expectedSeaKeys.add(`context-engine/wasm/${grammarWasmFile}`);
      }
      expect(Object.keys(seaAssets).sort()).toEqual([...expectedSeaKeys].sort());
      for (const [packageName, files] of Object.entries(CONTEXT_ENGINE_RUNTIME_FILES)) {
        for (const file of files) {
          if (!file.endsWith(".wasm")) continue;
          const original = await realpath(resolve(sources[packageName]!, file));
          const stagedBytes = await readFile(resolve(stagedNodeModules, packageName, file));
          expect(stagedBytes.equals(await readFile(original)), `${packageName}/${file}`).toBe(true);
          // 两个 npm 包都有同名核心，SEA 只能选 web-tree-sitter 的版本。
          if (packageName === "@vscode/tree-sitter-wasm" && file === "wasm/tree-sitter.wasm") continue;
          expect(await realpath(seaAssets[`context-engine/wasm/${basename(file)}`])).toBe(original);
        }
      }
      // 用实际 staging 文件构造归档清单夹具。即使上次解包的字节还在，也不能为本次漏打或未解包代答。
      const entries = (await readdir(stagedNodeModules, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => ({
          path: `/${relative(packageDir, resolve(entry.parentPath, entry.name)).replaceAll("\\", "/")}`,
          packState: entry.name.endsWith(".wasm") ? "unpack" : "pack",
        }));
      await verifyAsarContextEngineAssets(entries, packageDir);
      const dartEntry = `/node_modules/${CONTEXT_ENGINE_VENDORED_WASM_PACKAGE}/${GRAMMAR_WASM_FILES.dart}`;
      await expect(verifyAsarContextEngineAssets(
        entries.filter(({ path }) => path !== dartEntry), packageDir,
      )).rejects.toThrow(dartEntry);
      await expect(verifyAsarContextEngineAssets(
        entries.map((entry) => entry.path === dartEntry ? { ...entry, packState: "pack" } : entry), packageDir,
      )).rejects.toThrow(dartEntry);

      const dart = resolve(stagedNodeModules, CONTEXT_ENGINE_VENDORED_WASM_PACKAGE, GRAMMAR_WASM_FILES.dart);
      await rm(dart);
      await expect(verifyAsarContextEngineAssets(entries, packageDir)).rejects.toThrow(
        /missing runtime asset .*tree-sitter-dart\.wasm/i,
      );
      await writeFile(dart, "corrupt grammar");
      await expect(verifyContextEngineAssets(stagedNodeModules, { wasmOnly: true })).rejects.toThrow(
        /WASM SHA-256 mismatch .*tree-sitter-dart\.wasm/i,
      );
    } finally {
      await rm(fakeStagingRoot, { force: true, recursive: true });
    }
  });

  it("无源码发布目录实际解析 TS 和五种 vendored 语言，缺件或错件仅使对应语言降级到 FTS", async () => {
    const root = await mkdtemp(resolve(await realpath(tmpdir()), "zcode-staged-parser-"));
    const nodeModulesDir = resolve(root, "node_modules");
    const vendored = resolve(nodeModulesDir, CONTEXT_ENGINE_VENDORED_WASM_PACKAGE);
    try {
      await stageContextEngineAssets({ contextEngineRoot, nodeModulesDir, stripSourcemaps: (source: string) => source });
      const entryFile = await prepareStagedProbe(root);
      await verifyContextEngineAssets(nodeModulesDir, { entryFile });
      await expectStagedIndex(entryFile, "intact");

      const dart = resolve(vendored, GRAMMAR_WASM_FILES.dart);
      await rm(dart);
      await expect(verifyContextEngineAssets(nodeModulesDir, { entryFile })).rejects.toThrow(
        /missing runtime asset .*tree-sitter-dart\.wasm/i,
      );
      await expectStagedIndex(entryFile, "missing");

      // 错件本身是有效 WASM，单做 WebAssembly.validate 会误放行。
      await copyFile(resolve(vendored, GRAMMAR_WASM_FILES.kotlin), dart);
      await expect(verifyContextEngineAssets(nodeModulesDir, { entryFile })).rejects.toThrow(
        /WASM SHA-256 mismatch .*tree-sitter-dart\.wasm/i,
      );
      await expectStagedIndex(entryFile, "swapped");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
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
