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
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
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
 * Context Engine grammar WASM filenames (synchronized with `packages/context-engine/src/languages.ts`).
 * `@vscode/tree-sitter-wasm` ships many unused languages; only the grammars the
 * Context Engine registry actually references are packaged into desktop `app.asar`
 * and `bundled-agents/glm`.
 */
export const CONTEXT_ENGINE_GRAMMAR_WASM_FILES = [
  "tree-sitter-typescript.wasm",
  "tree-sitter-tsx.wasm",
  "tree-sitter-javascript.wasm",
  "tree-sitter-python.wasm",
  "tree-sitter-go.wasm",
  "tree-sitter-rust.wasm",
  "tree-sitter-java.wasm",
  "tree-sitter-c-sharp.wasm",
  "tree-sitter-cpp.wasm",
  "tree-sitter-php.wasm",
  "tree-sitter-ruby.wasm",
  "tree-sitter-bash.wasm",
];

/**
 * Vendored grammars that are NOT in `@vscode/tree-sitter-wasm` (v3 M3).
 * Source of truth: `packages/context-engine/wasm/` (from `tree-sitter-wasms@0.1.13`,
 * Unlicense). They are staged as a synthetic `@zcode/context-engine-wasm` package next
 * to `@vscode/tree-sitter-wasm`; the runtime resolver looks there first and falls back
 * to the package-relative directory in dev.
 */
export const CONTEXT_ENGINE_VENDORED_WASM_FILES = [
  "tree-sitter-dart.wasm",
  "tree-sitter-kotlin.wasm",
  "tree-sitter-swift.wasm",
  "tree-sitter-scala.wasm",
  "tree-sitter-lua.wasm",
];

/** Synthetic package name used to stage vendored grammars next to the vscode grammars. */
export const CONTEXT_ENGINE_VENDORED_WASM_PACKAGE = "@zcode/context-engine-wasm";

/**
 * Root runtime modules required inside `app.asar/node_modules` (excluding `electron`,
 * plus dynamic-createRequire Context Engine WASM packages).
 */
export const ASAR_RUNTIME_MODULE_ROOTS = [
  ...DESKTOP_NODE_RUNTIME_EXTERNALS.filter((moduleName) => moduleName !== "electron"),
  "@vscode/tree-sitter-wasm",
  "web-tree-sitter",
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

/**
 * Single source of truth for `asarUnpack` patterns.
 * Uses `**\/node_modules/...` because app-builder-lib evaluates `asarUnpack`
 * against the source path relative to `appDir` (`.packaged-staging/node_modules/...`),
 * rather than the remapped `to: "node_modules"` destination.
 */
export function createDesktopAsarUnpackPatterns(targetPlatformKey) {
  return [
    "**/node_modules/@vscode/tree-sitter-wasm/wasm/*.wasm",
    "**/node_modules/@zcode/context-engine-wasm/*.wasm",
    "**/node_modules/web-tree-sitter/**/*.wasm",
    "**/node_modules/@napi-rs/keyring-*/**/*.node",
    `**/node_modules/node-pty/prebuilds/${targetPlatformKey}/**`,
    "**/node_modules/ssh2/util/*.exe",
  ];
}

export function isExpectedUnpackedRuntimeFile(normalizedAsarRelativePath, targetPlatformKey) {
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

const CONTEXT_ENGINE_VSCODE_ALLOWED_FILES = new Set([
  "package.json",
  "LICENSE",
  "LICENSE.txt",
  "LICENSE.md",
  "wasm/tree-sitter.js",
  "wasm/tree-sitter.wasm",
  ...CONTEXT_ENGINE_GRAMMAR_WASM_FILES.map((fileName) => `wasm/${fileName}`),
]);

const WEB_TREE_SITTER_ALLOWED_FILES = new Set([
  "package.json",
  "LICENSE",
  "tree-sitter.js",
  "tree-sitter.cjs",
  "tree-sitter.wasm",
]);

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

  if (moduleName === "@vscode/tree-sitter-wasm") {
    return CONTEXT_ENGINE_VSCODE_ALLOWED_FILES.has(normalized);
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

  if (moduleName === "web-tree-sitter") {
    return WEB_TREE_SITTER_ALLOWED_FILES.has(normalized);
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

      if (stripSourcemaps && SOURCEMAP_STRIP_EXTENSIONS.has(extname(entry.name))) {
        const content = readFileSync(sourcePath, "utf8");
        const stripped = stripSourceMappingUrlComments(content);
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
 * Locate `packages/context-engine/wasm` for the vendored grammars.
 *
 * Prefers the workspace package (pnpm symlink in CI, hoisted copy locally) and falls
 * back to the repo-relative source directory so a fresh checkout without a rebuilt
 * hoisted copy still stages the assets.
 */
function resolveVendoredContextEngineWasmDir(moduleLookupRoots) {
  for (const lookupRoot of moduleLookupRoots) {
    const candidates = [
      resolve(lookupRoot, "node_modules", "@zcode/context-engine", "wasm"),
      resolve(lookupRoot, "packages", "context-engine", "wasm"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Stage vendored grammars as a synthetic package beside `@vscode/tree-sitter-wasm`.
 *
 * Runtime resolver candidate (see `treeSitter.ts::resolveVendoredGrammarWasm`) is
 * `<node_modules-of-@vscode/tree-sitter-wasm>/@zcode/context-engine-wasm/<file>`,
 * so staging into the same `node_modules` directory keeps dev/bundled/packaged layouts
 * on one resolution rule.
 */
export function stageVendoredContextEngineWasm({ stagingNodeModulesDir, moduleLookupRoots }) {
  const sourceDir = resolveVendoredContextEngineWasmDir(moduleLookupRoots);
  if (!sourceDir) {
    return { staged: false, filesCopied: 0 };
  }
  const targetDir = resolve(stagingNodeModulesDir, CONTEXT_ENGINE_VENDORED_WASM_PACKAGE);
  rmSync(targetDir, { force: true, recursive: true });
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(
    resolve(targetDir, "package.json"),
    `${JSON.stringify({ name: CONTEXT_ENGINE_VENDORED_WASM_PACKAGE, private: true }, null, 2)}\n`,
    "utf8",
  );
  let filesCopied = 0;
  for (const fileName of CONTEXT_ENGINE_VENDORED_WASM_FILES) {
    const sourcePath = resolve(sourceDir, fileName);
    if (!existsSync(sourcePath)) {
      continue;
    }
    copyFileSync(sourcePath, resolve(targetDir, fileName));
    filesCopied += 1;
  }
  return { staged: filesCopied > 0, filesCopied };
}

/**
 * Resolve and stage the minimal whitelist runtime closure into a staging `node_modules`
 * folder ready to be copied directly into `app.asar` by electron-builder in a single pass.
 */
export function stageDesktopRuntimeNodeModules({
  stagingNodeModulesDir,
  moduleLookupRoots,
  targetPlatformKey,
}) {
  rmSync(stagingNodeModulesDir, { force: true, recursive: true });
  mkdirSync(stagingNodeModulesDir, { recursive: true });

  const packages = [];
  for (const entry of resolveExpectedAsarRuntimeClosureEntries({
    moduleLookupRoots,
    targetPlatformKey,
  })) {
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

  // vendored grammar（dart/kotlin/swift/scala/lua）作为合成包一起进 asar；
  // 缺失时仅告警不抛错——对应语言会降级成文本索引，但不能阻断打包。
  const vendored = stageVendoredContextEngineWasm({
    stagingNodeModulesDir,
    moduleLookupRoots,
  });
  if (vendored.staged) {
    packages.push({
      moduleName: CONTEXT_ENGINE_VENDORED_WASM_PACKAGE,
      filesCopied: vendored.filesCopied,
    });
  }

  return packages;
}

export function resolveExpectedAsarRuntimeClosureEntries({
  moduleLookupRoots,
  targetPlatformKey,
}) {
  return collectRuntimeModuleClosureEntries(
    ASAR_RUNTIME_MODULE_ROOTS,
    moduleLookupRoots,
  ).filter((entry) => !isPackagedRuntimeModuleSkipped({ moduleName: entry.moduleName, targetPlatformKey }));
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
