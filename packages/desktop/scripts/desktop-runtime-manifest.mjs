import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { nodePtyTargetFiles } from "../../../apps/zcode-cli/packages/cli/scripts/terminal-runtime-assets.mjs";
import { resolveTargetNodePtyPackageRoot, unpackWindowsPtyChildPath } from "./node-pty-package-assets.mjs";
import { dirname, extname, join, relative, resolve } from "node:path";
import {
  CONTEXT_ENGINE_RUNTIME_FILES,
  stageContextEngineAssets,
  verifyContextEngineAssets,
} from "../../../scripts/context-engine-assets.mjs";
import { keyringPlatformPackage } from "../../../scripts/stage-credential-keyring.mjs";
import { stripSourceMappingUrlComments } from "./packaged-sourcemap-cleanup.mjs";
import { collectRuntimeModuleClosureEntries } from "./runtime-dependency-closure.mjs";

const requireFromManifest = createRequire(import.meta.url);

/**
 * Shared Node-process externals for tsup (`main`, `host`, `scheduler`, `extension-host`).
 * Electron built-ins and CJS-only / dynamic-require packages remain external and are
 * staged as a minimal whitelist closure into `app.asar/node_modules`.
 */
export const DESKTOP_NODE_RUNTIME_EXTERNALS = [
  "electron",
  "node-pty",
  "@napi-rs/keyring",
  "ssh2",
  "undici",
  "@larksuiteoapi/node-sdk",
  "yaml",
  // node-forge uses dynamic require("crypto") internally and crashes when inlined into ESM.
  "node-forge",
  "pkijs",
  "ws",
  "yazl",
];

/**
 * Desktop 运行时入口的唯一清单。动态 Worker、utilityProcess 和 preload 不一定能由
 * package.json 或静态依赖闭包完整推导，staging、平台 preflight、afterPack 与模块图必须
 * 消费同一份清单，避免新增入口只在某一条打包链路里出现。
 */
export const DESKTOP_RUNTIME_ENTRY_FILES = [
  "out/main/bootstrap.js",
  "out/main/index.js",
  "out/main/browserWebmRecorder.js",
  "out/main/storageScanWorker.js",
  "out/host/index.js",
  "out/scheduler/index.js",
  "out/extension-host/index.js",
  "out/preload/embeddedBrowserJavaScriptDialog.cjs",
  "out/preload/browserVideoRecorder.cjs",
  "out/preload/index.cjs",
  "out/preload/resourceManager.cjs",
  "out/preload/cuaPermissionPanel.cjs",
  // tsup 的 entry key 和 Main 读取的都是扁平文件；源目录下的 index.ts 不是产物路径。
  "out/preload/pluginSandbox.cjs",
  "out/plugin-sandbox/plugin-sandbox-alias.js",
  "out/plugin-sandbox/gen-ui.js",
  "out/main/assets/playwright-injected-script-source.js",
  "out/renderer/index.html",
];

export function resolveDesktopRuntimeEntryPaths(desktopPackageRoot) {
  return DESKTOP_RUNTIME_ENTRY_FILES.map((relativePath) => resolve(desktopPackageRoot, relativePath));
}

// 保留桌面打包策略入口；资产清单由桌面、Server 与 SEA 共用。
export {
  CONTEXT_ENGINE_GRAMMAR_WASM_FILES,
  CONTEXT_ENGINE_VENDORED_WASM_FILES,
  CONTEXT_ENGINE_VENDORED_WASM_PACKAGE,
} from "../../../scripts/context-engine-assets.mjs";

// 只有普通 JS 依赖走 desktop 的闭包解析。grammar 由引擎声明，不能先从桌面或提升目录
// 解析另一版包的传递依赖。带 JS 入口的两包仍需参加最终模块图检查，合成包只查资产。
const desktopModuleRoots = DESKTOP_NODE_RUNTIME_EXTERNALS.filter((name) => name !== "electron");
export const ASAR_RUNTIME_MODULE_ROOTS = [
  ...desktopModuleRoots,
  ...Object.keys(CONTEXT_ENGINE_RUNTIME_FILES).filter((name) =>
    CONTEXT_ENGINE_RUNTIME_FILES[name].some((file) => file.endsWith(".js")),
  ),
];

/**
 * Critical runtime packages verified inside `app.asar/node_modules` by `afterPack` and `bundle.mjs`.
 */
export const REQUIRED_ASAR_RUNTIME_MODULES = [
  ...ASAR_RUNTIME_MODULE_ROOTS,
  // Critical ssh2 transitive CJS modules verified explicitly so SSH key parsing never breaks.
  "asn1",
  "bcrypt-pbkdf",
  "tweetnacl",
];

// 动态 grammar 不在 JS 模块图中。只查 sidecar 会被上轮残件骗过，只查 asar 目录又看不见坏字节。
// 重打包候选、afterPack 和最终 bundle 必须核对同一组归档路径、解包标志及物理文件。
export async function verifyAsarContextEngineAssets(asarEntries, unpackedDir) {
  const states = new Map(asarEntries.map(({ path, packState }) => [path, packState]));
  const problems = [];
  for (const [name, files] of Object.entries(CONTEXT_ENGINE_RUNTIME_FILES)) {
    for (const file of files) {
      const path = `/node_modules/${name}/${file}`;
      if (!states.has(path)) problems.push(`缺少 ${path}`);
      else if (file.endsWith(".wasm") && states.get(path) !== "unpack") {
        problems.push(`未解包 ${path}`);
      }
    }
  }
  if (problems.length) throw new Error(`app.asar Context Engine 资产异常: ${problems.join(", ")}`);
  await verifyContextEngineAssets(join(unpackedDir, "node_modules"), { wasmOnly: true });
}

// new Worker / utilityProcess.fork / node-pty 动态加载的入口不会出现在静态 import 图中。
// 同时要求本次归档登记、解包标记和实际文件；上一次遗留的 sidecar 不能代答。
export async function verifyDesktopRuntimeEntries(asarEntries, unpackedDir, targetPlatformKey) {
  const states = new Map(asarEntries.map(({ path, packState }) => [path, packState]));
  for (const relativePath of DESKTOP_RUNTIME_ENTRY_FILES) {
    const archivePath = `/${relativePath}`;
    if (!states.has(archivePath)) {
      throw new Error(`app.asar 缺少进程入口: ${archivePath}`);
    }
  }
  // keyring 在 try/catch 里按平台动态 require，模块图会将它当可选依赖，不能只看包目录。
  const keyring = keyringPlatformPackage(targetPlatformKey);
  const keyringRoot = `node_modules/${keyring}`;
  if (!states.has(`/${keyringRoot}/package.json`)) {
    throw new Error(`app.asar 缺少 keyring 清单: /${keyringRoot}/package.json`);
  }
  const requiredUnpacked = [
    `${keyringRoot}/keyring.${keyring.slice("@napi-rs/keyring-".length)}.node`,
    ...nodePtyTargetFiles(targetPlatformKey).map((file) => `node_modules/node-pty/${file}`),
  ];
  for (const path of requiredUnpacked) {
    if (states.get(`/${path}`) !== "unpack") throw new Error(`app.asar 缺少已解包的运行时资源: /${path}`);
    const info = await stat(join(unpackedDir, path));
    if (!info.isFile() || !info.size) throw new Error(`无效的运行时文件: /${path}`);
  }
}

/**
 * Single source of truth for `asarUnpack` patterns.
 * Uses `**\/node_modules/...` because app-builder-lib evaluates `asarUnpack`
 * against the source path relative to `appDir` (`.packaged-staging/<target>/node_modules/...`),
 * rather than the remapped `to: "node_modules"` destination.
 */
export function createDesktopAsarUnpackPatterns(targetPlatformKey) {
  return [
    "**/node_modules/@vscode/tree-sitter-wasm/wasm/*.wasm",
    "**/node_modules/@zcode/context-engine-wasm/*.wasm",
    "**/node_modules/web-tree-sitter/**/*.wasm",
    "**/node_modules/@napi-rs/keyring-*/**/*.node",
    ...(targetPlatformKey.startsWith("linux-") ? ["**/node_modules/**/*.so{,.*}"] : []),
    // Windows 的输出 Worker 和 console-list 子进程还会相对加载 lib 内的 JS。
    ...(targetPlatformKey.startsWith("win32-") ? ["**/node_modules/node-pty/lib/**"] : []),
    `**/node_modules/node-pty/prebuilds/${targetPlatformKey}/**`,
    "**/node_modules/ssh2/util/*.exe",
  ];
}

export function isExpectedUnpackedRuntimeFile(normalizedAsarRelativePath, targetPlatformKey) {
  if (targetPlatformKey.startsWith("win32-") && normalizedAsarRelativePath.startsWith("node_modules/node-pty/lib/")) {
    return true;
  }
  if (/\.(?:node|dll|dylib|exe|wasm)$/i.test(normalizedAsarRelativePath)) {
    return true;
  }
  if (/\.so(?:\.\d+)*$/i.test(normalizedAsarRelativePath)) {
    return true;
  }
  return (
    normalizedAsarRelativePath ===
    `node_modules/node-pty/prebuilds/${targetPlatformKey}/spawn-helper`
  );
}

/**
 * Verify in `beforePack` that every staged file requiring extraction out of `app.asar`
 * actually matches `app-builder-lib`'s `asarUnpack` filter using its source path on disk.
 */
export function verifyStagedAsarUnpackCoverage({
  stagedNodeModulesDir,
  desktopPackageRoot,
  patterns,
  targetPlatformKey,
}) {
  const { getFileMatchers } = requireFromManifest("app-builder-lib/out/fileMatcher");
  const matchers = getFileMatchers(
    { asarUnpack: patterns },
    "asarUnpack",
    resolve(desktopPackageRoot, "dist", "app"),
    {
      macroExpander: (value) => value,
      customBuildOptions: {},
      globalOutDir: resolve(desktopPackageRoot, "dist"),
      defaultSrc: desktopPackageRoot,
    },
  );
  const unpackFilter = matchers?.[0]?.createFilter();
  if (!unpackFilter) {
    throw new Error("[desktop-runtime-manifest] Failed to construct app-builder-lib asarUnpack matcher");
  }

  const missed = [];
  function walkStaged(currentDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walkStaged(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const asarRelativePath = `node_modules/${relative(stagedNodeModulesDir, fullPath).replaceAll("\\", "/")}`;
      if (!isExpectedUnpackedRuntimeFile(asarRelativePath, targetPlatformKey)) {
        continue;
      }
      const stat = statSync(fullPath);
      if (!unpackFilter(fullPath, stat)) {
        missed.push(relative(desktopPackageRoot, fullPath).replaceAll("\\", "/"));
      }
    }
  }

  if (existsSync(stagedNodeModulesDir)) {
    walkStaged(stagedNodeModulesDir);
  }

  if (missed.length > 0) {
    throw new Error(
      `[desktop-runtime-manifest] staged files missed by electron-builder asarUnpack (source path filter):\n- ${missed.join("\n- ")}`,
    );
  }
}

const SKIPPED_OPTIONAL_RUNTIME_PACKAGES = new Set([
  // Build/header/type-only packages never required by prebuilt desktop runtime.
  "@types/node",
  "node-addon-api",
  "node-gyp",
  "undici-types",
  // Optional ssh2 native optimization; ssh2 falls back cleanly to pure JS.
  "cpu-features",
  "nan",
  // Renderer handles PDFs; canvas native bindings are unused on desktop Node processes.
  "@napi-rs/canvas",
]);

const SOURCEMAP_STRIP_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".css"]);
const PRUNED_EXTENSIONS = new Set([
  ".map",
  ".pdb",
  ".lib",
  ".exp",
  ".ilk",
  ".tsbuildinfo",
]);
const PRUNED_DECLARATION_RE = /\.d\.[cm]?ts$/i;
// Only prune top-level documentation/test directories inside a dependency package;
// never strip nested `doc/` subdirectories (e.g. `yaml/dist/doc/` contains runtime JS code).
const PRUNED_DIRECTORY_RE =
  /^(?:\.github|\.vscode|\.idea|docs|man|examples?|tests?|__tests__|coverage)\//i;
const LICENSE_FILE_RE = /^(?:LICENSE|LICENCE|NOTICE|COPYING|THIRD[-_]?PARTY)/i;
const PRUNED_DOC_PREFIX_RE = /^(?:README|CHANGELOG|HISTORY|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY)/i;

export function isPackagedRuntimeModuleSkipped({ moduleName, targetPlatformKey }) {
  if (SKIPPED_OPTIONAL_RUNTIME_PACKAGES.has(moduleName)) {
    return true;
  }
  if (
    moduleName.startsWith("@napi-rs/canvas-") ||
    moduleName.startsWith("@lydell/node-pty-") ||
    moduleName.startsWith("@img/sharp-")
  ) {
    return true;
  }
  if (moduleName.startsWith("@napi-rs/keyring-")) {
    return moduleName !== keyringPlatformPackage(targetPlatformKey);
  }
  return false;
}

export function shouldIncludePackagedRuntimeFile({ moduleName, relativePath, targetPlatformKey }) {
  const normalized = relativePath.replaceAll("\\", "/");
  const baseName = normalized.split("/").pop() ?? normalized;

  if (Object.hasOwn(CONTEXT_ENGINE_RUNTIME_FILES, moduleName)) {
    return CONTEXT_ENGINE_RUNTIME_FILES[moduleName].includes(normalized);
  }

  if (PRUNED_DECLARATION_RE.test(normalized) || PRUNED_EXTENSIONS.has(extname(normalized))) {
    return false;
  }

  if (!LICENSE_FILE_RE.test(baseName)) {
    if (PRUNED_DOC_PREFIX_RE.test(baseName)) {
      return false;
    }
    if (PRUNED_DIRECTORY_RE.test(normalized)) {
      return false;
    }
  }

  if (moduleName === "node-pty") {
    if (normalized === "package.json" || LICENSE_FILE_RE.test(baseName)) {
      return true;
    }
    if (normalized.startsWith("lib/")) {
      return !normalized.endsWith(".test.js");
    }
    if (normalized.startsWith(`prebuilds/${targetPlatformKey}/`)) {
      return true;
    }
    return false;
  }

  if (moduleName === "@larksuiteoapi/node-sdk") {
    if (normalized.startsWith("es/") || normalized.startsWith("types/")) {
      return false;
    }
  }

  if (moduleName === "ssh2") {
    // sshcrypto.node is an optional NAN addon built against host Node headers during pnpm install;
    // it mismatches Electron ABI and ssh2/lib/protocol/crypto.js falls back cleanly to node:crypto.
    if (
      normalized.startsWith("lib/protocol/crypto/build/") ||
      normalized.startsWith("lib/protocol/crypto/src/") ||
      normalized === "lib/protocol/crypto/binding.gyp"
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Copy a single runtime package into a clean staging directory with file pruning
 * and optional inline stripping of trailing `//# sourceMappingURL=...` comments.
 */
export function stagePrunedRuntimePackage({
  moduleName,
  sourceModulePath,
  targetModulePath,
  targetPlatformKey,
  stripSourcemaps = true,
}) {
  rmSync(targetModulePath, { force: true, recursive: true });
  mkdirSync(targetModulePath, { recursive: true });

  let filesCopied = 0;

  function visit(currentDir, relativeDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const sourcePath = join(currentDir, entry.name);

      if (entry.isDirectory()) {
        // Avoid duplicating package-local nested `node_modules` unless explicitly needed;
        // closure resolution already lifts real dependency versions cleanly when safe,
        // while keeping nested dirs only if an explicit package ever needs version isolation.
        if (entry.name === "node_modules") {
          continue;
        }
        visit(sourcePath, relativePath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (!shouldIncludePackagedRuntimeFile({ moduleName, relativePath, targetPlatformKey })) {
        continue;
      }

      const targetPath = join(targetModulePath, relativePath);
      mkdirSync(dirname(targetPath), { recursive: true });

      const ptyChildLauncher = moduleName === "node-pty" && targetPlatformKey.startsWith("win32-") &&
        (relativePath === "lib/windowsConoutConnection.js" || relativePath === "lib/windowsPtyAgent.js");
      if (ptyChildLauncher || (stripSourcemaps && SOURCEMAP_STRIP_EXTENSIONS.has(extname(entry.name)))) {
        const content = readFileSync(sourcePath, "utf8");
        const staged = ptyChildLauncher ? unpackWindowsPtyChildPath(content, relativePath) : content;
        const stripped = stripSourcemaps ? stripSourceMappingUrlComments(staged) : staged;
        if (stripped !== content) {
          writeFileSync(targetPath, stripped, "utf8");
          filesCopied += 1;
          continue;
        }
      }

      copyFileSync(sourcePath, targetPath);
      filesCopied += 1;
    }
  }

  visit(sourceModulePath, "");
  return filesCopied;
}

/**
 * Resolve and stage the minimal whitelist runtime closure into a staging `node_modules`
 * folder ready to be copied directly into `app.asar` by electron-builder in a single pass.
 */
export async function stageDesktopRuntimeNodeModules({
  stagingNodeModulesDir,
  moduleLookupRoots,
  targetPlatformKey,
  contextEngineRoot = resolve(import.meta.dirname, "../../context-engine"),
}) {
  rmSync(stagingNodeModulesDir, { force: true, recursive: true });
  mkdirSync(stagingNodeModulesDir, { recursive: true });

  const packages = [];
  try {
    for (const entry of resolveExpectedAsarRuntimeClosureEntries({
      moduleLookupRoots,
      targetPlatformKey,
    })) {
      // 与 glm、Server 走同一条显式资产复制路径，不重复遍历整包。
      if (Object.hasOwn(CONTEXT_ENGINE_RUNTIME_FILES, entry.moduleName)) continue;
      if (!entry.sourceModulePath) {
        throw new Error(
          `[desktop-runtime-manifest] missing required runtime module: ${entry.moduleName}`,
        );
      }

      const targetModulePath = resolve(stagingNodeModulesDir, entry.moduleName);
      const filesCopied = stagePrunedRuntimePackage({
        moduleName: entry.moduleName,
        sourceModulePath: entry.sourceModulePath,
        targetModulePath,
        targetPlatformKey,
        stripSourcemaps: true,
      });
      packages.push({ moduleName: entry.moduleName, filesCopied });
    }

    const assets = await stageContextEngineAssets({
      contextEngineRoot,
      nodeModulesDir: stagingNodeModulesDir,
      stripSourcemaps: stripSourceMappingUrlComments,
    });
    return [...packages, ...assets];
  } catch (error) {
    // beforePack 的 staging 目录是本函数独占的临时输出；失败后清空，重试不会混入半套依赖。
    rmSync(stagingNodeModulesDir, { force: true, recursive: true });
    throw error;
  }
}

export function resolveExpectedAsarRuntimeClosureEntries({
  moduleLookupRoots,
  targetPlatformKey,
}) {
  // npm 为兼容多平台把所有 keyring 变体声明成 optional，唯独本目标的绑定必须进入闭包。
  const entries = collectRuntimeModuleClosureEntries(
    [...desktopModuleRoots, keyringPlatformPackage(targetPlatformKey)], moduleLookupRoots,
  ).filter(
    (entry) => !isPackagedRuntimeModuleSkipped({ moduleName: entry.moduleName, targetPlatformKey }),
  );
  const sourceModulePath = resolveTargetNodePtyPackageRoot({
    desktopPackageRoot: moduleLookupRoots[0],
    targetPlatform: { os: targetPlatformKey.split("-")[0], key: targetPlatformKey },
  });
  return entries.map((entry) => entry.moduleName === "node-pty"
    ? { ...entry, sourceModulePath, packageJsonPath: join(sourceModulePath, "package.json") }
    : entry);
}

/**
 * Stage only Playwright's generated `injectedScriptSource.js` (~302 KB) + LICENSE
 * into `out/main/assets/` so production `app.asar` never ships the full 8.27 MB package.
 */
export function stagePlaywrightInjectedScriptAsset({ desktopPackageRoot, outMainDir }) {
  const packageJsonPath = requireFromManifest.resolve("playwright-core/package.json", {
    paths: [desktopPackageRoot],
  });
  const packageRoot = dirname(packageJsonPath);
  const sourceScriptPath = join(packageRoot, "lib", "generated", "injectedScriptSource.js");
  if (!existsSync(sourceScriptPath)) {
    throw new Error(`Missing playwright-core generated script: ${sourceScriptPath}`);
  }

  const assetsDir = join(outMainDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  copyFileSync(sourceScriptPath, join(assetsDir, "playwright-injected-script-source.js"));

  const licensePath = join(packageRoot, "LICENSE");
  if (existsSync(licensePath)) {
    copyFileSync(licensePath, join(assetsDir, "playwright-core-LICENSE.txt"));
  }
}
