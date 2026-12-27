/* eslint-disable max-lines -- Electron Builder config keeps related packaging hooks together so build order stays explicit. */
import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { runCommand, runCommandAndReadStdout } from "../../scripts/spawn-command.mjs";
import { verifyAgentRuntimeAssets } from "./scripts/stage-agent-bundle.mjs";
import { loadBuiltinProviderConfig } from "../../scripts/builtin-provider-config.mjs";
import { noticesFileName, stageElectronNotices } from "../../scripts/third-party-notices.mjs";
import { resolveNativeSearchReleasePlan } from "../../scripts/native-search-tools-config.mjs";
import { getBuildMetadata } from "./scripts/build-metadata.mjs";
import {
  createDesktopAsarUnpackPatterns,
  isExpectedUnpackedRuntimeFile,
  resolveExpectedAsarRuntimeClosureEntries,
  stageDesktopRuntimeNodeModules,
  verifyAsarContextEngineAssets,
  verifyDesktopRuntimeEntries,
  verifyStagedAsarUnpackCoverage,
} from "./scripts/desktop-runtime-manifest.mjs";
import { cleanupPackagedSourcemaps } from "./scripts/packaged-sourcemap-cleanup.mjs";
import { pruneIncompatiblePlatformPackages } from "./scripts/packaged-platform-dependency-prune.mjs";
import { getTargetPlatform } from "./scripts/target-platform.mjs";
import {
  DEFAULT_LINUX_PACKAGE_FORMATS,
  DEFAULT_MAC_PACKAGE_FORMATS,
  resolveElectronBuilderTargetsForFormats,
  resolveExpectedPackageArtifactFileNames,
  resolvePackageFormats,
} from "./scripts/platform-package-formats.mjs";
import { resolvePlatformSigningPlan } from "./scripts/platform-signing.mjs";
import { buildAttachmentFileAssociations, ATTACHMENT_FILE_ASSOCIATION_GROUPS } from "./scripts/attachment-file-associations.mjs";
import {
  assertMacPackagedInfoPlist,
  assertMacPackagedNodePtyHelper,
  buildLinuxDesktopEntryFields,
  finalizeLinuxPackagedAssets,
  LINUX_DESKTOP_CATEGORY,
  LINUX_DESKTOP_DESCRIPTION,
  LINUX_DESKTOP_SYNOPSIS,
  MAC_APP_CATEGORY,
  MAC_APP_MINIMUM_SYSTEM_VERSION,
  runPlatformPackagePreflight,
  verifyDesktopNativeTools,
} from "./scripts/platform-package-assets.mjs";
import {
  resolveDesktopArtifactSuffix,
  resolveDesktopProductIdentity,
} from "./scripts/desktop-product-identity.mjs";
import { createWindowsPowerShellSecurityArgs } from "./scripts/powershell-command.mjs";
import {
  isSharpRequiredByComputerUse,
  SHARP_RUNTIME_ROOTS,
  verifyStagedSharp,
} from "./scripts/sharp-package-assets.mjs";
import { isRealComputerUseProducerInstalled } from "./scripts/computer-use-producer.mjs";
import { verifyStagedKoffi } from "./scripts/koffi-package-assets.mjs";
import {
  finalizePackagedWindowsCuaHelper,
  resolveElectronBuilderWindowsTarget,
} from "./scripts/windows-cua-helper-assets.mjs";
import {
  findDesktopNativePackageViolations,
  parseAsarListWithPackState,
} from "./scripts/desktop-native-package-policy.mjs";
import { verifyPackagedAsarModuleGraph } from "./scripts/packaged-asar-module-graph.mjs";
import { replaceAppAsarFromStaging } from "./scripts/app-asar-repack.mjs";

const buildMetadata = getBuildMetadata();
const targetPlatform = getTargetPlatform();
// 非 Windows 目标按 ZCODE_PACKAGE_FORMATS 选择产物格式；Windows 保持既有 dir + Inno 流程。
const selectedPlatformFormats = resolvePackageFormats({ os: targetPlatform.os });
const macPackageTargets = resolveElectronBuilderTargetsForFormats(
  targetPlatform.os === "darwin" ? selectedPlatformFormats : DEFAULT_MAC_PACKAGE_FORMATS,
);
const linuxPackageTargets = resolveElectronBuilderTargetsForFormats(
  targetPlatform.os === "linux" ? selectedPlatformFormats : DEFAULT_LINUX_PACKAGE_FORMATS,
);
// 只按环境变量是否存在决定是否签名/公证；空凭据产未签名产物，绝不输出凭据值。
const macSigningPlan = resolvePlatformSigningPlan({ os: "darwin", env: process.env });
// 修复原因：Windows Chrome 导入入口已暂时隐藏，默认安装包不应继续携带、签名或校验原生 helper。
// 代码和完整供应链保留在显式 opt-in 后，便于未来恢复而不影响当前发布流程。
const shouldPackageWindowsBrowserImportHelper =
  targetPlatform.os === "win32" && process.env.ZCODE_ENABLE_WINDOWS_BROWSER_IMPORT === "1";
const builtinProviderConfig = await loadBuiltinProviderConfig();
const desktopProductIdentity = resolveDesktopProductIdentity({
  ...process.env,
  ZCODE_ENV: builtinProviderConfig.environment,
});
const nativeSearchReleasePlan = resolveNativeSearchReleasePlan({
  platform: targetPlatform.os,
  arch: targetPlatform.arch,
});
const workspaceRoot = resolve(import.meta.dirname, "../..");
const desktopPackageRoot = import.meta.dirname;
// Computer Use Helper (Windows runtime) 只随真实 producer 打包；开源占位包下跳过随包资源与校验。
const shouldPackageComputerUseHelper = isRealComputerUseProducerInstalled({ desktopPackageRoot });
const HELPER_FILENAME = "zcode-browser-import-helper.exe";
const BROWSER_IMPORT_HELPER = `browser-import/${HELPER_FILENAME}`;
const runtimeModuleLookupRoots = [
  desktopPackageRoot,
  workspaceRoot,
  resolve(desktopPackageRoot, "node_modules", ".pnpm", "node_modules"),
  resolve(workspaceRoot, "node_modules", ".pnpm", "node_modules"),
];
// 不同架构可共用 checkout；beforePack / afterPack 只能重建、清理本目标的暂存目录。
// 保留末级 node_modules，便于 app-builder-lib 按磁盘源路径匹配 asarUnpack。
const stagedRuntimeRootDir = resolve(desktopPackageRoot, ".packaged-staging", targetPlatform.key);
const stagedRuntimeNodeModulesDir = resolve(stagedRuntimeRootDir, "node_modules");
const desktopDistDir = process.env.ZCODE_DESKTOP_DIST_DIR || "dist";
const DEFAULT_ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/";
// `pnpm exec asar` 依赖 `.bin/asar`，但 @electron/asar 仅是 electron-builder 传递依赖时，
// Linux CI（pnpm hoisted）往往解析不到该二进制，`asar list` 未运行即 exit 1。
// 显式依赖 @electron/asar 并用 Node 直接执行 CLI，避免跨平台找不齐 shim。
const requireFromConfig = createRequire(import.meta.url);
const desktopElectronVersion = requireFromConfig("./package.json").devDependencies.electron;
const asarCliPath = resolve(
  dirname(requireFromConfig.resolve("@electron/asar/package.json")),
  "bin",
  "asar.js",
);

function resolveElectronDownloadMirror(env = process.env) {
  const existingMirror =
    env.ZCODE_ELECTRON_RUNTIME_MIRROR ||
    env.NPM_CONFIG_ELECTRON_MIRROR ||
    env.npm_config_electron_mirror ||
    env.npm_package_config_electron_mirror ||
    env.ELECTRON_MIRROR;
  if (existingMirror?.trim()) {
    return existingMirror.trim();
  }

  return DEFAULT_ELECTRON_MIRROR;
}
const shouldEnableWindowsVsign =
  process.platform === "win32" && process.env.ZCODE_ENABLE_WINDOWS_SIGN === "1";
const commandStdoutMaxBuffer = 64 * 1024 * 1024;
// 产物后缀只标记后端环境（_TEST）；身份靠 productName 区分，生产后端的 Preview 包没有后缀。
const desktopArtifactEnvSuffix = resolveDesktopArtifactSuffix(process.env);

const PACKAGING_PRUNE_PATTERNS = [
  "!**/*.map",
  "!**/*.pdb",
  "!**/README*",
  "!**/CHANGELOG*",
  "!**/CONTRIBUTING*",
  "!**/CODE_OF_CONDUCT*",
  "!**/SECURITY*",
  // Runtime `node_modules` directory pruning belongs exclusively to `desktop-runtime-manifest.mjs`
  // (`shouldIncludePackagedRuntimeFile`) + `verifyPackagedAsarModuleGraph`; keep legacy non-runtime ignores below.
  "!node_modules/shadcn/**",
  "!node_modules/@ts-morph/**",
  "!node_modules/ts-morph/**",
  "!node_modules/@babel/**",
  "!node_modules/caniuse-lite/**",
  "!node_modules/browserslist/**",
  "!node_modules/baseline-browser-mapping/**",
  "!node_modules/node-gyp/**",
  "!node_modules/node-addon-api/**",
  "!node_modules/cpu-features/**",
  "!node_modules/nan/**",
];

// Windows 生产包只保留运行时 JS / 原生 addon / 数据文件。下面都是构建链或调试产物，
// 运行时不会加载：PDB 调试符号、链接器中间文件、TypeScript 声明与增量缓存。
// 角色链（@wdio/webdriverio）、打包工具（@electron/*）和 E2E 报告包只在开发工作区使用，
// 显式排除可避免 pnpm collector 在 hoisted 布局下把它们带进安装包。
// 不移除 node-pty prebuild、keyring .node 或 out/ 下的运行时资产。
const WINDOWS_PRODUCTION_PRUNE_PATTERNS =
  targetPlatform.os === "win32"
    ? [
        "!**/*.pdb",
        "!**/*.lib",
        "!**/*.exp",
        "!**/*.ilk",
        "!**/*.d.ts",
        "!**/*.d.mts",
        "!**/*.d.cts",
        "!**/*.tsbuildinfo",
        "!**/*.dSYM/**",
        "!node_modules/@wdio/**",
        "!node_modules/wdio-*/**",
        "!node_modules/webdriverio/**",
        "!node_modules/@electron/**",
        "!node_modules/@zcode/e2e-report/**",
      ]
    : [];

function buildDesktopArtifactName(platformName, extension = "${ext}") {
  // 测试环境产物必须和正式安装包文件名区分，避免上传、下载或人工验收时混用。
  return `\${productName}-\${version}-${platformName}-\${arch}${desktopArtifactEnvSuffix}.${extension}`;
}

function runAsarCommand(args) {
  runCommand(process.execPath, [asarCliPath, ...args], {
    cwd: import.meta.dirname,
    env: process.env,
  });
}

function runAsarCommandAndReadStdout(args) {
  return runCommandAndReadStdout(process.execPath, [asarCliPath, ...args], {
    cwd: import.meta.dirname,
    env: process.env,
    // app.asar 在当前桌面包体积较大，asar list 输出可能超过默认缓冲并触发 ENOBUFS。
    // 这里显式放大缓冲，避免“为了判断是否需要注入”反而把打包流程误判失败。
    maxBuffer: commandStdoutMaxBuffer,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function runTimedSync(label, fn) {
  const startMs = Date.now();
  console.log(`[ci][timer] ${label} start`);
  try {
    return fn();
  } finally {
    console.log(`[ci][timer] ${label} end duration_ms=${Date.now() - startMs}`);
  }
}

async function runTimedAsync(label, fn) {
  const startMs = Date.now();
  console.log(`[ci][timer] ${label} start`);
  try {
    return await fn();
  } finally {
    console.log(`[ci][timer] ${label} end duration_ms=${Date.now() - startMs}`);
  }
}

function resolveAppAsarPath(context) {
  return resolve(resolvePackagedResourcesDir(context), "app.asar");
}

function resolvePackagedResourcesDir(context) {
  // macOS 的根在 .app/Contents/Resources，按 builder 的目标目录定位，不能按构建宿主猜。
  return context.packager.getResourcesDir(context.appOutDir);
}

function normalizeAsarEntry(entry) {
  return entry.trim().replaceAll("\\", "/");
}

function readPackagedAsarEntries(appAsarPath) {
  if (!existsSync(appAsarPath)) {
    throw new Error(`打包产物缺少 app.asar: ${appAsarPath}`);
  }
  return parseAsarListWithPackState(
    runAsarCommandAndReadStdout(["list", "--is-pack", appAsarPath]),
  );
}

function assertPackagedRuntimeClosurePresent(asarEntries) {
  const entrySet = new Set(asarEntries.map((entry) => normalizeAsarEntry(entry.path)));
  const expectedModules = resolveExpectedAsarRuntimeClosureEntries({
    moduleLookupRoots: runtimeModuleLookupRoots,
    targetPlatformKey: targetPlatform.key,
  });
  const missingModules = [];

  for (const runtimeModule of expectedModules) {
    if (!runtimeModule.sourceModulePath) {
      console.warn(
        `[afterPack] runtime module not found, skip verification: ${runtimeModule.moduleName}`,
      );
      continue;
    }
    const moduleRoot = `/node_modules/${runtimeModule.moduleName}`;
    if (entrySet.has(moduleRoot)) {
      continue;
    }
    const prefix = `${moduleRoot}/`;
    let found = false;
    for (const entry of entrySet) {
      if (entry.startsWith(prefix)) {
        found = true;
        break;
      }
    }
    if (!found) {
      missingModules.push(runtimeModule.moduleName);
    }
  }

  if (missingModules.length > 0) {
    throw new Error(`app.asar 缺少运行时依赖: ${missingModules.join(", ")}`);
  }
}

async function finalizePackagedAppAsar(context) {
  const appAsarPath = resolveAppAsarPath(context);
  // beforePack 只能证明源路径能匹配过滤器；以实际 asar 标记决定是否补解包，不能依赖恰有 sourcemap。
  const forceRepack = readPackagedAsarEntries(appAsarPath).some(
    ({ path, packState }) =>
      packState === "pack" && isExpectedUnpackedRuntimeFile(path.slice(1), targetPlatform.key),
  );
  await cleanupPackagedSourcemaps({
    appAsarPath,
    forceRepack,
    resourcesDir: resolvePackagedResourcesDir(context),
    runAsarCommand,
    runTimedSync,
    runTimedAsync,
    replaceAppAsarFromStaging: ({ sourceDir }) =>
      replaceAppAsarFromStaging({
        sourceDir,
        appAsarPath,
        targetPlatformKey: targetPlatform.key,
        runAsarCommand,
        verifyUnpacked: async (dir, candidatePath) => {
          const entries = readPackagedAsarEntries(candidatePath);
          assertPackagedNativeResourcePolicy(entries);
          await verifyDesktopRuntimeEntries(entries, dir, targetPlatform.key);
          await verifyAsarContextEngineAssets(entries, dir);
        },
      }),
    pruneStagingDirectory:
      targetPlatform.key === "win32-x64" &&
      process.env.ZCODE_PRUNE_PACKAGED_PLATFORM_DEPENDENCIES === "1"
        ? (stagingDir) => pruneIncompatiblePlatformPackages(stagingDir, targetPlatform)
        : null,
    skipAppAsar: false,
  });
}

function assertPackagedNativeResourcePolicy(asarEntries) {
  const violations = findDesktopNativePackageViolations(asarEntries, targetPlatform.key);
  if (violations.length > 0) {
    // supportedArchitectures 允许工作区准备多平台依赖，但安装包只能携带目标平台资源。
    // 之前 Canvas 和 node-pty 的其他平台 native 被同时写进 asar/unpacked，包体被放大数百 MiB。
    throw new Error(`桌面 native 资源边界校验失败:\n- ${violations.join("\n- ")}`);
  }
}

function assertPackagedCuaSharp(context) {
  if (!isSharpRequiredByComputerUse({ desktopPackageRoot })) return;
  const resourcesDir = resolvePackagedResourcesDir(context);
  const problems = SHARP_RUNTIME_ROOTS.flatMap((pluginRelativePath) =>
    verifyStagedSharp({ resourcesDir, targetPlatform, pluginRelativePath })
      .map((problem) => `${pluginRelativePath}: ${problem}`),
  );
  if (problems.length > 0) {
    throw new Error(
      `node_repl sharp runtime is incomplete in the packaged app:\n- ${problems.join("\n- ")}`,
    );
  }
}

function assertPackagedCuaKoffi(context) {
  const problems = verifyStagedKoffi({
    resourcesDir: resolvePackagedResourcesDir(context),
    targetPlatform,
  });
  if (problems.length > 0) {
    throw new Error(
      `CUA plugin koffi runtime is incomplete in the packaged app:\n- ${problems.join("\n- ")}`,
    );
  }
}

function assertSignedWindowsHelper(context, relativeHelperPath) {
  if (context.electronPlatformName !== "win32" || !shouldEnableWindowsVsign) return;
  const helperPath = resolve(context.appOutDir, "resources", relativeHelperPath);
  const appExecutablePath = resolve(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.exe`,
  );
  const script = [
    "$helper=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $zcodeArg0;",
    "$app=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $zcodeArg1;",
    "if($helper.Status -ne 'Valid' -or $app.Status -ne 'Valid'){",
    "[Console]::Error.WriteLine(('Authenticode status invalid: helper={0} ({1}); app={2} ({3})' -f $helper.Status,$helper.StatusMessage,$app.Status,$app.StatusMessage));",
    "exit 23};",
    "if($null -eq $helper.SignerCertificate -or $null -eq $app.SignerCertificate){",
    "[Console]::Error.WriteLine('Authenticode signer certificate missing');exit 24};",
    "if($helper.SignerCertificate.Thumbprint -ne $app.SignerCertificate.Thumbprint){",
    "[Console]::Error.WriteLine(('Authenticode signer mismatch: helper={0}; app={1}' -f $helper.SignerCertificate.Thumbprint,$app.SignerCertificate.Thumbprint));",
    "exit 25};",
  ].join("");
  // Bugfix 原因：extraResources 下的 EXE 是否进入 electron-builder 默认签名遍历会随版本变化；
  // 同时 Windows PowerShell 的 `-Command` 不会把尾随路径放进 `$args`，旧校验因此固定误报 exit 23。
  // 发布态改用 EncodedCommand，并从 PSHOME 显式加载系统 Security 模块，避免 pwsh 继承的
  // PSModulePath 让 Windows PowerShell 5.1 错误加载不兼容模块。
  runCommand(
    "powershell.exe",
    createWindowsPowerShellSecurityArgs(script, [helperPath, appExecutablePath]),
  );
}

function signWindowsHelper(context, relativeHelperPath) {
  if (context.electronPlatformName !== "win32" || !shouldEnableWindowsVsign) return;
  const helperPath = resolve(context.appOutDir, "resources", relativeHelperPath);
  runCommand("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    resolve(workspaceRoot, "scripts/sign-windows.ps1"),
    "-FilePath",
    helperPath,
  ]);
}

/** @type {import("electron-builder").Configuration} */
export default {
  appId: desktopProductIdentity.appId,
  // Linux deb 打包（fpm）会校验 package metadata 中的 homepage、author.email、maintainer。
  // CI 环境下若这些字段缺失会在产物阶段直接失败。这里统一在构建配置补齐，避免依赖外部注入。
  extraMetadata: {
    version: buildMetadata.appVersion,
    zcodeProductFlavor: desktopProductIdentity.flavor,
    homepage: "https://zcode.z.ai",
    author: {
      name: "ZCode",
      email: "dev@zcode.z.ai",
    },
    // Linux desktop entry 文件名与 Electron 的 app_id/WM_CLASS 对齐，Preview 身份不共用 zcode.desktop。
    desktopName: `${desktopProductIdentity.linuxExecutableName}.desktop`,
  },
  // macOS 签名阶段会对 Electron Framework 下每个语言包逐个 codesign。
  // 默认全量语言会产生大量 locale.pak 签名调用，显著拉长打包时长。
  // 这里仅保留当前产品必需语言，减少签名文件数并缩短 CI 总耗时。
  // builder 按语言包文件名精确匹配：Windows/Linux 是 locales/en-US.pak，macOS 见 mac.electronLanguages。
  electronLanguages: ["en-US", "zh-CN"],
  // builder 的依赖树推导不稳定；显式读取 package.json，避免开发与安装包版本分叉。
  electronVersion: desktopElectronVersion,
  // 旧 Windows 协议注册可能在应用 JS 重写注册表前注入 --inspect-brk。
  // 在签名前关闭原生 Inspector 参数，覆盖升级后首次启动；保留 Agent 所需的 RunAsNode。
  ...(targetPlatform.os === "win32"
    ? { electronFuses: { enableNodeCliInspectArguments: false } }
    : {}),
  electronDownload: {
    // ELECTRON_MIRROR 是 @electron/get 的全局环境变量，会覆盖 dmg-builder 等
    // generic artifact 自己传入的 mirrorOptions，导致 builder 辅助包被错误拼到 Electron runtime 镜像目录。
    // 这里改用 electron-builder 的专用配置，只影响 Electron runtime zip 下载。
    mirror: resolveElectronDownloadMirror(),
  },
  productName: desktopProductIdentity.productName,
  directories: {
    // macOS arm64/x64 CI 可能共享同一个 checkout 并行打包。
    // 输出根目录允许按架构隔离，避免一个 job 清理 dist 时删除另一个 job 正在签名的 .app。
    output: desktopDistDir,
    buildResources: "build",
  },
  files: [
    "out/**/*",
    "package.json",
    // out/ 与 stagedRuntimeNodeModulesDir 都已经按白名单与扩展名裁剪完毕。
    ...PACKAGING_PRUNE_PATTERNS,
    ...WINDOWS_PRODUCTION_PRUNE_PATTERNS,
    {
      from: stagedRuntimeNodeModulesDir,
      to: "node_modules",
      filter: ["**/*"],
    },
  ],
  asarUnpack: createDesktopAsarUnpackPatterns(targetPlatform.key),
  // 返回 false 告知 electron-builder 跳过 rebuild 与默认 900+ node_modules 全量收集，
  // 运行时 node_modules 由 beforePack 阶段的白名单闭包一次性组装并随主包直接压入 app.asar。
  beforeBuild: async () => false,
  beforePack: async (context) => {
    // 直接传 builder --arm64 不会改写 ZCODE_TARGET_ARCH；在清理 staging 之前拦住错目标。
    const { Arch } = requireFromConfig("electron-builder");
    const actualKey = `${context.electronPlatformName}-${Arch[context.arch]}`;
    if (actualKey !== targetPlatform.key) {
      throw new Error(`electron-builder 目标 ${actualKey} 与资产目标 ${targetPlatform.key} 不符`);
    }
    try {
      // 非 Windows 目标先做平台资产与宿主校验：缺 agent bundle/搜索工具/node-pty/icon 时
      // 在打包前聚合报错，不静默产出坏包（Windows 既有流程保持不变）。
      if (targetPlatform.os !== "win32") {
        runTimedSync("beforePack:platformPreflight", () =>
          runPlatformPackagePreflight({ targetPlatform, desktopPackageRoot }),
        );
      }
      await verifyAgentRuntimeAssets(
        resolve(desktopPackageRoot, "bundled-agents", targetPlatform.key, "glm"), targetPlatform.key,
      );
      const stagedPackages = await runTimedAsync("beforePack:stageDesktopRuntimeNodeModules", () =>
        stageDesktopRuntimeNodeModules({
          contextEngineRoot: resolve(workspaceRoot, "packages/context-engine"),
          stagingNodeModulesDir: stagedRuntimeNodeModulesDir,
          moduleLookupRoots: runtimeModuleLookupRoots,
          targetPlatformKey: targetPlatform.key,
        }),
      );
      runTimedSync("beforePack:verifyStagedAsarUnpackCoverage", () =>
        verifyStagedAsarUnpackCoverage({
          stagedNodeModulesDir: stagedRuntimeNodeModulesDir,
          desktopPackageRoot,
          patterns: createDesktopAsarUnpackPatterns(targetPlatform.key),
          targetPlatformKey: targetPlatform.key,
        }),
      );
      console.log(`[beforePack] staged whitelist runtime node_modules packages=${stagedPackages.length}`);
    } catch (error) {
      // beforePack 失败时 afterPack 不会执行；主动清理暂存根，避免下一次打包捡到半成品。
      rmSync(stagedRuntimeRootDir, { force: true, recursive: true });
      throw error;
    }
  },
  afterExtract: async (context) => {
    const framework = context.packager.info.framework;
    // 此时 macOS 尚未将 Electron.app 改为产品名，但 builder 已将两份许可移进该包的 Resources。
    const isMac = context.electronPlatformName === "darwin";
    const resources = isMac
      ? resolve(context.appOutDir, framework.distMacOsAppName, "Contents", "Resources")
      : resolvePackagedResourcesDir(context);
    await stageElectronNotices(isMac ? resources : context.appOutDir, resources, framework.version);
  },
  afterPack: async (context) => {
    try {
      const actualWindowsTarget =
        context.electronPlatformName === "win32"
          ? resolveElectronBuilderWindowsTarget({
              electronPlatformName: context.electronPlatformName,
              arch: context.arch,
              configuredTargetPlatform: targetPlatform,
            })
          : null;
      // 真实 resources 复制后、签名前校验；未签名包同样必须能拉起 Windows Host。
      await runTimedAsync("afterPack:verifyDesktopNativeTools", () =>
        verifyDesktopNativeTools(resolve(resolvePackagedResourcesDir(context), "tools"), targetPlatform),
      );
      await runTimedAsync("afterPack:finalizePackagedAppAsar", () =>
        finalizePackagedAppAsar(context),
      );
      const asarEntries = runTimedSync("afterPack:listAppAsarEntries", () =>
        readPackagedAsarEntries(resolveAppAsarPath(context)),
      );
      runTimedSync("afterPack:assertPackagedRuntimeClosurePresent", () =>
        assertPackagedRuntimeClosurePresent(asarEntries),
      );
      runTimedSync("afterPack:assertPackagedNativeResourcePolicy", () =>
        assertPackagedNativeResourcePolicy(asarEntries),
      );
      await runTimedAsync("afterPack:verifyContextEngineAssets", async () => {
        // 不论本次是否因 sourcemap 清理触发重打包，都核对最终 sidecar 和独立 Agent 的实际字节。
        // Agent 是独立的 release 入口，必须从 zcode.cjs 的真实位置解析，不能只看目录里恰好有文件。
        const resources = resolvePackagedResourcesDir(context);
        await verifyAsarContextEngineAssets(asarEntries, resolve(resources, "app.asar.unpacked"));
        await verifyAgentRuntimeAssets(resolve(resources, "glm"), targetPlatform.key);
      });
      await runTimedAsync("afterPack:verifyDesktopRuntimeEntries", () =>
        verifyDesktopRuntimeEntries(asarEntries, `${resolveAppAsarPath(context)}.unpacked`, targetPlatform.key),
      );
      runTimedSync("afterPack:verifyPackagedAsarModuleGraph", () => {
        const result = verifyPackagedAsarModuleGraph({
          appAsarPath: resolveAppAsarPath(context),
          targetPlatformKey: targetPlatform.key,
        });
        console.log(`[afterPack] verified reachable app.asar modules count=${result.visitedFilesCount}`);
      });
      runTimedSync("afterPack:assertPackagedCuaSharp", () => assertPackagedCuaSharp(context));
      runTimedSync("afterPack:assertPackagedCuaKoffi", () => assertPackagedCuaKoffi(context));
      if (actualWindowsTarget && shouldPackageComputerUseHelper) {
        await runTimedAsync("afterPack:finalizePackagedWindowsCuaHelper", () =>
          finalizePackagedWindowsCuaHelper({
            resourcesDir: resolvePackagedResourcesDir(context),
            targetPlatform: actualWindowsTarget,
            electronVersion: desktopElectronVersion,
          }),
        );
      }
      if (context.electronPlatformName === "darwin") {
        runTimedSync("afterPack:assertMacInfoPlistAssociations", () =>
          assertMacPackagedInfoPlist({
            appOutDir: context.appOutDir,
            schemes: ["zcode"],
            fileAssociationExtensions: ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap(
              (group) => group.extensions,
            ),
          }),
        );
        runTimedSync("afterPack:assertMacNodePtyHelper", () =>
          assertMacPackagedNodePtyHelper({
            appOutDir: context.appOutDir,
            targetPlatform,
          }),
        );
      }
      if (context.electronPlatformName === "linux") {
        runTimedSync("afterPack:finalizeLinuxPackagedAssets", () =>
          finalizeLinuxPackagedAssets({
            appOutDir: context.appOutDir,
            productIdentity: desktopProductIdentity,
            targetPlatform,
          }),
        );
      }
      if (actualWindowsTarget) {
        signWindowsHelper(context, "tools/runtime-host/zcode-runtime-host.exe");
      }
      if (shouldPackageWindowsBrowserImportHelper) {
        runTimedSync("afterPack:signWindowsBrowserImportHelper", () =>
          signWindowsHelper(context, BROWSER_IMPORT_HELPER),
        );
      }
    } finally {
      rmSync(stagedRuntimeRootDir, { force: true, recursive: true });
    }
  },
  afterSign: async (context) => {
    if (context.electronPlatformName === "win32") {
      assertSignedWindowsHelper(context, "tools/runtime-host/zcode-runtime-host.exe");
    }
    if (shouldPackageWindowsBrowserImportHelper) {
      runTimedSync("afterSign:assertSignedWindowsBrowserImportHelper", () =>
        assertSignedWindowsHelper(context, BROWSER_IMPORT_HELPER),
      );
    }
  },
  extraResources: [
    ...(targetPlatform.os === "win32"
      ? [
          {
            from: `bundled-tools/${targetPlatform.key}/runtime-host/zcode-runtime-host.exe`,
            to: "tools/runtime-host/zcode-runtime-host.exe",
          },
        ]
      : []),
    { from: resolve(workspaceRoot, noticesFileName), to: noticesFileName },
    {
      // ZCode 浏览器连接器（Chrome 扩展）。Main 在用户打开「扩展文件夹」时把它同步到数据目录，
      // 用户从那里加载；包内路径只作为同步源（macOS 的选择框进不了 .app）。
      from: "resources/chrome-extension",
      to: "chrome-extension",
      filter: ["**/*"],
    },
    {
      // 正式包不能依赖仓库目录读取社区、反馈等内置兜底配置。
      // 显式放入 resources/config，与主进程的 process.resourcesPath 解析保持一致。
      from: resolve(workspaceRoot, "config/default.json"),
      to: "config/default.json",
    },
    {
      // Provider Registry 的 ZCode Built-in Config 是静态 Provider/Model 事实的唯一内置来源。
      // 显式随包发布，避免正式 Host 回退到旧 Catalog/Preset hardcode。
      from: builtinProviderConfig.sourcePath,
      to: "config/provider/zcode-builtin.json",
    },
    {
      // 应用图标：打包后放入 resources 目录，主进程通过 process.resourcesPath 加载
      from: "build/icon.png",
      to: "icon.png",
    },
    {
      // Windows 独立图标：开发态和打包态都统一走同一套任务栏/窗口图标资源。
      from: "build/icon_windows.png",
      to: "icon_windows.png",
    },
    ...(targetPlatform.os === "win32"
      ? [
          {
            // Windows 托盘图标：Tray 在打包态只能稳定读取 resources 下的独立资源。
            // 这里不复用窗口 PNG，避免通知区域在高 DPI 下退化成模糊缩放图。
            from: "build/icon.ico",
            to: "tray_icon.ico",
          },
        ]
      : []),
    ...(targetPlatform.os === "win32" && shouldPackageComputerUseHelper
      ? [
          {
            // 根因：electron-builder 会跳过 from 根目录下的 node_modules；主树与依赖树必须分开映射，
            // 否则安装包有 manifest/entry，却会在 Helper 启动时缺 express/Sharp。
            from: `bundled-tools/${targetPlatform.key}/cua-helper`,
            to: "tools/cua-helper",
            filter: ["**/*", "!node_modules{,/**/*}"],
          },
          {
            from: `bundled-tools/${targetPlatform.key}/cua-helper/node_modules`,
            to: "tools/cua-helper/node_modules",
            filter: ["**/*", "!**/*.map"],
          },
        ]
      : []),
    {
      // agent 运行时资产，打包到 resources/glm。
      // 桌面端内置的是 agent 的 JS bundle（glm/zcode.cjs，由 prepare:agent-bundle 生成），
      // Host 进程用 app 自带的 Electron Node runtime（ELECTRON_RUN_AS_NODE）执行 `zcode.cjs app-server --stdio`，
      // 不再随包内置独立 Node 二进制。远端 SSH/WSL 仍走原生二进制（无 Electron）。
      from: `bundled-agents/${targetPlatform.key}/glm`,
      to: "glm",
      filter: ["**/*", ".node-bundle-meta.json", "!node_modules{,/**/*}", "!**/*.map"],
    },
    {
      // 与 CUA helper 相同，electron-builder 会跳过 from 根下的 node_modules。
      // 单独映射依赖树，避免安装后只剩 zcode.cjs 而缺少 keyring 和动态 grammar。
      from: `bundled-agents/${targetPlatform.key}/glm/node_modules`,
      to: "glm/node_modules",
      filter: ["**/*", "!**/*.map"],
    },
    {
      // agent shell 之前完全依赖宿主系统 PATH，GUI 启动时经常拿不到用户自己装的 rg。
      // 这里把 ripgrep 作为桌面端内置 runtime tool 打进 resources/tools，
      // 后续 host/server 把该目录追加到 PATH；用户版本优先，缺失时再由随包 rg 兜底。
      from: `bundled-tools/${targetPlatform.key}/ripgrep`,
      to: "tools/ripgrep",
      filter: ["**/*"],
    },
    ...nativeSearchReleasePlan.extraResourceToolIds.map((toolId) => ({
      from: `bundled-tools/${targetPlatform.key}/${toolId}`,
      to: `tools/${toolId}`,
      filter: ["**/*"],
    })),
  ],
  // 仅跳过 electron-builder 默认重建与全量 node_modules 收集（由 beforeBuild + beforePack 接管）。
  allowMissingDependencies: false,
  // OAuth deep link 协议注册（macOS 打包后需要 Info.plist 中声明 CFBundleURLTypes）
  protocols: [
    {
      // 协议处理器的展示名之前使用小写 scheme，打包产物里的协议描述无法体现产品名。
      // 展示名跟随安装包身份；scheme 仍保持 zcode，因此两个应用中最后注册者会成为默认 handler。
      name: desktopProductIdentity.productName,
      schemes: ["zcode"],
    },
  ],
  // 「用 ZCode 打开」：向系统登记输入框支持的附件类型（备选程序，不抢默认），
  // 文件交给主进程后放进当前会话输入框，见 docs/desktop/open-file-with-zcode.md。
  fileAssociations: buildAttachmentFileAssociations(desktopProductIdentity.productName),
  win: {
    // Windows 安装包完全交由 Inno Setup (ISCC.exe + build/installer.iss) 编译；
    // electron-builder 只负责产出干净的 unpacked 目录（win-unpacked / win-arm64-unpacked）。
    target: ["dir"],
    artifactName: buildDesktopArtifactName("win"),
    signExts: [".node", ".dll"],
    // Bugfix: Windows CI 之前完全依赖 electron-builder 内置 signtool.exe，
    // 一旦 runner 的证书链路要求改走 vsigntool，打包阶段就会在内置签名环节卡死。
    // 这里通过自定义 sign hook 把所有 Windows 可执行文件统一切到仓库内的 vsigntool 封装，
    // 既保留 electron-builder 的签名时机，又和 CI 机器上的签名基础设施保持一致。
    ...(shouldEnableWindowsVsign
      ? {
          signtoolOptions: {
            sign: "./scripts/sign-windows-hook.cjs",
          },
        }
      : {}),
  },
  // macOS 默认产 dmg + zip（可选 dir）；仅在显式环境变量凭据齐全时启用签名/公证，
  // 缺省明确产未签名产物。顶层 protocols / fileAssociations 决定 Info.plist 内容，afterPack 会断言写入。
  mac: {
    target: macPackageTargets,
    artifactName: buildDesktopArtifactName("mac"),
    ...(macSigningPlan.signingEnabled ? {} : { identity: null }),
    hardenedRuntime: macSigningPlan.signingEnabled,
    gatekeeperAssess: false,
    notarize: macSigningPlan.notarizationEnabled,
    icon: "build/icon.png",
    category: MAC_APP_CATEGORY,
    minimumSystemVersion: MAC_APP_MINIMUM_SYSTEM_VERSION,
  },
  // Linux 默认产 AppImage + deb（可选 dir）；明确不做 GPG/仓库签名。
  // 图标、桌面入口与可执行名统一由 platform-package-assets.mjs 提供，afterPack 再校验并写入解包目录的 .desktop。
  linux: {
    target: linuxPackageTargets,
    // builder 的 ${arch} 在 AppImage/deb 会分别展开成 x86_64/amd64；发行清单统一用目标 key 的架构。
    artifactName: buildDesktopArtifactName("linux").replace("${arch}", targetPlatform.arch),
    executableName: desktopProductIdentity.linuxExecutableName,
    icon: "build/icon.png",
    category: LINUX_DESKTOP_CATEGORY,
    synopsis: LINUX_DESKTOP_SYNOPSIS,
    description: LINUX_DESKTOP_DESCRIPTION,
    syncDesktopName: true,
    desktop: {
      entry: buildLinuxDesktopEntryFields({
        productName: desktopProductIdentity.productName,
        executableName: desktopProductIdentity.linuxExecutableName,
      }),
    },
  },
  afterAllArtifactBuild: async ({ outDir, artifactPaths }) => {
    // 同版本重打时，磁盘里可能还留着旧包。只信本次 builder 回报的完整路径。
    const expected = resolveExpectedPackageArtifactFileNames({
      os: targetPlatform.os,
      arch: targetPlatform.arch,
      formats: selectedPlatformFormats,
      productName: desktopProductIdentity.productName,
      version: buildMetadata.appVersion,
      envSuffix: desktopArtifactEnvSuffix,
    });
    const built = new Set(artifactPaths.map((path) => resolve(path)));
    const missing = expected.filter((name) => !built.has(resolve(outDir, name)));
    if (missing.length) throw new Error(`本次 builder 未产出: ${missing.join(", ")}`);
    return [];
  },
  // 缺省 publish 会从仓库或 CI 环境推断更新源，不能让 builder 抢先写出未验收的清单。
  publish: null,
  detectUpdateChannel: false,
};
