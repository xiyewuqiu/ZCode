// macOS / Linux 打包阶段的平台资产与前置校验。
//
// 目标：在不复制第二套打包流程的前提下，为 electron-builder 配置与 bundle.mjs
// 提供唯一一份平台元数据、缺失资产 fail-fast 检查，以及 afterPack 的平台产物断言。
// 目标平台 preflight 只服务非 Windows；交付目录中的原生工具则由全部平台共用一套校验。
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { verifyRuntimeHostPe } from "../../../scripts/build-windows-runtime-host.mjs";
import { verifyNativeSearchBinaryTarget } from "../../../scripts/native-search-tools-verify.mjs";
import { resolve } from "node:path";
import { keyringPlatformPackage } from "../../../scripts/stage-credential-keyring.mjs";
import {
  resolveNativeSearchBuildPlan,
  resolveNativeSearchReleasePlan,
} from "../../../scripts/native-search-tools-config.mjs";
import { isSharpRequiredByComputerUse, SHARP_RUNTIME_ROOTS, verifyStagedSharp } from "./sharp-package-assets.mjs";
import { resolveTargetNodePtyPackageRoot } from "./node-pty-package-assets.mjs";
import {
  resolveDesktopRuntimeEntryPaths,
} from "./desktop-runtime-manifest.mjs";
import { resolveTargetPlatform } from "./target-platform.mjs";
import {
  collectPackageToolProblems,
  parsePackageFormatsForOs,
} from "./platform-package-formats.mjs";
import { formatPlatformSigningStatus, resolvePlatformSigningPlan } from "./platform-signing.mjs";

// extraResources 缺源时 builder 可能只告警；签名关闭时也必须证明 Host 和搜索工具随包交付。
// 仅静态读取目标文件头，不在构建机执行目标程序，也不以签名前的摘要判断已签名文件。
export async function verifyDesktopNativeTools(toolsDir, { os, arch }) {
  if (os === "win32") {
    const host = resolve(toolsDir, "runtime-host/zcode-runtime-host.exe");
    verifyRuntimeHostPe(await readFile(host), arch);
  }
  const plan = resolveNativeSearchBuildPlan({ platform: os, arch, outputDir: toolsDir });
  for (const id of plan.runtimeToolIds) {
    const file = plan.binaries[id];
    const info = await stat(file);
    if (!info.isFile() || (os !== "win32" && (info.mode & 0o111) === 0)) {
      throw new Error(`内置搜索工具不是可执行文件: ${file}`);
    }
    verifyNativeSearchBinaryTarget(file, { platform: os, arch });
  }
}

export const LINUX_DESKTOP_CATEGORY = "Development";
export const LINUX_DESKTOP_SYNOPSIS = "ZCode Desktop Agent";
export const LINUX_DESKTOP_DESCRIPTION =
  "ZCode Desktop Agent: unified desktop agent development environment.";
export const MAC_APP_CATEGORY = "public.app-category.developer-tools";
export const MAC_APP_MINIMUM_SYSTEM_VERSION = "12.0";

/**
 * electron-builder `linux.desktop.entry` 使用的元数据。
 * 与 afterPack 写入解包目录的 `.desktop` 文件保持同一份来源，避免两边漂移。
 */
export function buildLinuxDesktopEntryFields({ productName, executableName }) {
  return {
    Name: productName,
    Comment: LINUX_DESKTOP_DESCRIPTION,
    Categories: `${LINUX_DESKTOP_CATEGORY};`,
    StartupWMClass: executableName,
  };
}

export function resolveLinuxDesktopEntryPath({ appOutDir, executableName }) {
  return resolve(appOutDir, `${executableName}.desktop`);
}

export function renderLinuxDesktopEntry({ productName, executableName, description }) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${productName}`,
    `Comment=${description ?? LINUX_DESKTOP_DESCRIPTION}`,
    `Exec=${executableName} %U`,
    `Icon=${executableName}`,
    "Terminal=false",
    `StartupWMClass=${executableName}`,
    `Categories=${LINUX_DESKTOP_CATEGORY};`,
    "",
  ].join("\n");
}

function ensureExecutableBit(filePath) {
  const mode = statSync(filePath).mode;
  if ((mode & 0o111) === 0o111) return;
  // 只补可执行位，绝不覆盖 setuid/setgid 等已有权限位（例如 chrome-sandbox）。
  chmodSync(filePath, mode | 0o111);
}

/**
 * Linux afterPack：生成便携解包目录的 desktop entry 与图标副本，并校验可执行位。
 * 解包目录不是 deb/AppImage 安装态，desktop entry 是随包交付的模板，Exec/Icon 使用
 * 可执行文件名；后续 deb/AppImage 安装态由 electron-builder 的 linux.desktop 字段生成。
 */
export function finalizeLinuxPackagedAssets({
  appOutDir,
  productIdentity,
  targetPlatform,
  hostPlatform = process.platform,
}) {
  const executableName = productIdentity.linuxExecutableName;
  const executablePath = resolve(appOutDir, executableName);
  const iconSource = resolve(appOutDir, "resources", "icon.png");
  const problems = [];

  if (!existsSync(executablePath)) {
    problems.push(`主可执行文件缺失: ${executablePath}`);
  }
  if (!existsSync(iconSource)) {
    problems.push(`Linux 应用图标缺失: ${iconSource}`);
  }
  if (problems.length > 0) {
    throw new Error(`[afterPack:linux] Linux 解包产物不完整:\n- ${problems.join("\n- ")}`);
  }

  // node-pty Linux prebuild 只包含 pty.node（pty.node 的 afterPack 校验已覆盖）；
  // 解包目录的主可执行文件必须带可执行位，否则 Linux 用户无法直接启动。
  if (hostPlatform === "linux") {
    ensureExecutableBit(executablePath);
    if ((statSync(executablePath).mode & 0o111) === 0) {
      throw new Error(`[afterPack:linux] 主可执行文件缺少可执行权限: ${executablePath}`);
    }
  } else {
    console.log(
      `[afterPack:linux] 当前宿主 ${hostPlatform} 不支持 chmod，跳过可执行位校验: ${targetPlatform.key}`,
    );
  }

  const desktopEntryPath = resolveLinuxDesktopEntryPath({ appOutDir, executableName });
  writeFileSync(
    desktopEntryPath,
    renderLinuxDesktopEntry({
      productName: productIdentity.productName,
      executableName,
    }),
    "utf8",
  );
  // 图标副本与 desktop entry 同目录，便于用户把解包目录登记到本地应用菜单。
  copyFileSync(iconSource, resolve(appOutDir, `${executableName}.png`));

  console.log(`[afterPack:linux] desktop entry written: ${desktopEntryPath}`);
  return { desktopEntryPath, executablePath };
}

export function findMacAppBundleDir(appOutDir) {
  const entries = readdirSync(appOutDir, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && entry.name.endsWith(".app"),
  );
  if (entries.length !== 1) {
    throw new Error(
      `[afterPack:mac] 预期 ${appOutDir} 下只有一个 .app，实际找到 ${entries.length} 个`,
    );
  }
  return resolve(appOutDir, entries[0].name);
}

export function assertMacInfoPlistContent({ plistContent, schemes, fileAssociationExtensions }) {
  const problems = [];
  if (!plistContent.includes("CFBundleURLTypes")) {
    problems.push("Info.plist 缺少 CFBundleURLTypes（OAuth scheme 未注册）");
  }
  for (const scheme of schemes) {
    if (!plistContent.includes(`<string>${scheme}</string>`)) {
      problems.push(`Info.plist 缺少 OAuth scheme: ${scheme}`);
    }
  }
  if (fileAssociationExtensions.length > 0 && !plistContent.includes("CFBundleDocumentTypes")) {
    problems.push("Info.plist 缺少 CFBundleDocumentTypes（文件关联未注册）");
  }
  // 逐个确认 fileAssociations 的扩展名确实合并进 Info.plist。
  for (const extension of fileAssociationExtensions) {
    if (!plistContent.includes(`<string>${extension}</string>`)) {
      problems.push(`Info.plist 缺少文件关联扩展名: ${extension}`);
    }
  }
  return problems;
}

/**
 * macOS afterPack：复用顶层 protocols / fileAssociations 配置生成的 Info.plist 做断言。
 * 未签名产物也必须带齐 OAuth scheme 与文件关联声明。
 */
export function assertMacPackagedInfoPlist({
  appOutDir,
  schemes,
  fileAssociationExtensions,
}) {
  const appBundleDir = findMacAppBundleDir(appOutDir);
  const infoPlistPath = resolve(appBundleDir, "Contents", "Info.plist");
  if (!existsSync(infoPlistPath)) {
    throw new Error(`[afterPack:mac] Info.plist 缺失: ${infoPlistPath}`);
  }
  const plistContent = readFileSync(infoPlistPath, "utf8");
  const problems = assertMacInfoPlistContent({
    plistContent,
    schemes,
    fileAssociationExtensions,
  });
  if (problems.length > 0) {
    throw new Error(
      `[afterPack:mac] Info.plist 平台声明校验失败 (${infoPlistPath}):\n- ${problems.join("\n- ")}`,
    );
  }
  console.log(`[afterPack:mac] Info.plist verified: ${infoPlistPath}`);
  return { appBundleDir, infoPlistPath };
}

/**
 * macOS: node-pty 的 spawn-helper 必须随 prebuild 一起解包进 app.asar.unpacked 且可执行。
 */
export function assertMacPackagedNodePtyHelper({
  appOutDir,
  targetPlatform,
  hostPlatform = process.platform,
}) {
  const appBundleDir = findMacAppBundleDir(appOutDir);
  const helperPath = resolve(
    appBundleDir,
    "Contents",
    "Resources",
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
    "prebuilds",
    targetPlatform.key,
    "spawn-helper",
  );
  if (!existsSync(helperPath)) {
    throw new Error(`[afterPack:mac] node-pty spawn-helper 缺失: ${helperPath}`);
  }
  if (hostPlatform === "darwin") {
    ensureExecutableBit(helperPath);
    if ((statSync(helperPath).mode & 0o111) === 0) {
      throw new Error(`[afterPack:mac] node-pty spawn-helper 缺少可执行权限: ${helperPath}`);
    }
  }
  return { helperPath };
}

/**
 * 非 Windows 目标打包前的 fail-fast 校验。
 * 一次聚合所有缺失项，避免 electron-builder 跑到 afterPack 才暴露坏包。
 */
export function collectPlatformPreflightProblems({
  targetPlatform,
  desktopPackageRoot,
  hostPlatform = process.platform,
  hostArch = process.arch,
  formats,
  env = process.env,
  commandExists,
  signingPlan,
}) {
  const problems = [];
  if (targetPlatform.os === "win32") {
    return problems;
  }

  let resolvedFormats = [];
  try {
    resolvedFormats = parsePackageFormatsForOs({
      os: targetPlatform.os,
      raw: formats ?? env.ZCODE_PACKAGE_FORMATS ?? "",
    });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const effectiveSigningPlan =
    signingPlan ?? resolvePlatformSigningPlan({ os: targetPlatform.os, env });
  problems.push(...effectiveSigningPlan.problems);

  if (targetPlatform.os === "darwin" && hostPlatform !== "darwin") {
    problems.push(
      `macOS 产物只能在 macOS 宿主构建（当前宿主 ${hostPlatform}，目标 ${targetPlatform.key}）`,
    );
  }
  if (targetPlatform.os === "linux" && hostPlatform !== "linux") {
    problems.push(
      `Linux 产物只能在 Linux 宿主构建（当前宿主 ${hostPlatform}，目标 ${targetPlatform.key}）`,
    );
  }

  const requiredProductionFiles = resolveDesktopRuntimeEntryPaths(desktopPackageRoot);
  for (const filePath of requiredProductionFiles) {
    if (!existsSync(filePath)) {
      problems.push(`缺少生产构建产物: ${filePath}（先运行 pnpm build）`);
    }
  }

  const bundledAgentsRoot = resolve(desktopPackageRoot, "bundled-agents", targetPlatform.key, "glm");
  for (const relativePath of ["zcode.cjs", ".node-bundle-meta.json"]) {
    const filePath = resolve(bundledAgentsRoot, relativePath);
    if (!existsSync(filePath)) {
      problems.push(`缺少 Agent 运行时资产: ${filePath}（先运行 pnpm prepare:runtime-assets）`);
    }
  }

  const iconPath = resolve(desktopPackageRoot, "build", "icon.png");
  if (!existsSync(iconPath) || statSync(iconPath).size === 0) {
    problems.push(`缺少应用图标: ${iconPath}`);
  }

  const nativeSearchReleasePlan = resolveNativeSearchReleasePlan({
    platform: targetPlatform.os,
    arch: targetPlatform.arch,
  });
  if (!nativeSearchReleasePlan.enabled) {
    problems.push(`native search 未启用目标平台 ${targetPlatform.key}`);
  } else {
    const nativeSearchBuildPlan = resolveNativeSearchBuildPlan({
      platform: targetPlatform.os,
      arch: targetPlatform.arch,
      outputDir: resolve(desktopPackageRoot, "bundled-tools", targetPlatform.key),
    });
    for (const toolId of nativeSearchReleasePlan.runtimeToolIds) {
      const binaryPath = nativeSearchBuildPlan.binaries[toolId];
      if (!binaryPath || !existsSync(binaryPath)) {
        problems.push(
          `缺少内置搜索工具 ${toolId}: ${binaryPath ?? "<unknown>"}（先运行 pnpm prepare:native-search）`,
        );
      }
    }
  }

  try {
    resolveTargetNodePtyPackageRoot({ desktopPackageRoot, targetPlatform });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const keyringPackage = keyringPlatformPackage(targetPlatform.key);
  try {
    const requireFromDesktop = createRequire(resolve(desktopPackageRoot, "package.json"));
    requireFromDesktop.resolve(`${keyringPackage}/package.json`);
  } catch (error) {
    problems.push(
      `缺少 keyring 平台包 ${keyringPackage}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const stagedCuaPluginDir = resolve(
    bundledAgentsRoot,
    "packages",
    "zcode-cua-plugin",
  );
  if (existsSync(stagedCuaPluginDir)) {
    const koffiNativePath = resolve(
      stagedCuaPluginDir,
      "node_modules",
      "koffi",
      "build",
      "koffi",
      `${targetPlatform.os}_${targetPlatform.arch}`,
      "koffi.node",
    );
    if (!existsSync(koffiNativePath)) {
      problems.push(`缺少 CUA koffi 目标平台原生模块: ${koffiNativePath}`);
    }
  }

  if (isSharpRequiredByComputerUse({ desktopPackageRoot })) {
    for (const pluginRelativePath of SHARP_RUNTIME_ROOTS) {
      for (const problem of verifyStagedSharp({
        resourcesDir: resolve(desktopPackageRoot, "bundled-agents", targetPlatform.key),
        targetPlatform,
        pluginRelativePath,
      })) {
        problems.push(`${pluginRelativePath}: ${problem}`);
      }
    }
  }

  problems.push(
    ...collectPackageToolProblems({
      os: targetPlatform.os,
      formats: resolvedFormats,
      env,
      hostPlatform,
      hostArch,
      ...(commandExists ? { commandExists } : {}),
    }),
  );

  return problems;
}

export function runPlatformPackagePreflight({
  targetPlatform = resolveTargetPlatform(),
  desktopPackageRoot = resolve(import.meta.dirname, ".."),
  hostPlatform = process.platform,
  hostArch = process.arch,
  formats,
  env = process.env,
  commandExists,
  signingPlan,
} = {}) {
  let resolvedFormats = [];
  try {
    resolvedFormats = parsePackageFormatsForOs({
      os: targetPlatform.os,
      raw: formats ?? env.ZCODE_PACKAGE_FORMATS ?? "",
    });
  } catch {
    // 格式错误由 collectPlatformPreflightProblems 聚合进统一错误信息。
  }
  const effectiveSigningPlan =
    signingPlan ?? resolvePlatformSigningPlan({ os: targetPlatform.os, env });
  const signingStatus = formatPlatformSigningStatus(effectiveSigningPlan);
  if (signingStatus && targetPlatform.os !== "win32") {
    console.log(signingStatus);
  }

  const problems = collectPlatformPreflightProblems({
    targetPlatform,
    desktopPackageRoot,
    hostPlatform,
    hostArch,
    formats,
    env,
    commandExists,
    signingPlan: effectiveSigningPlan,
  });
  if (problems.length > 0) {
    const formatsLabel = resolvedFormats.length > 0 ? resolvedFormats.join(",") : "unknown";
    throw new Error(
      [
        `[platform-preflight] 目标平台 ${targetPlatform.key} 缺少打包前置资产/工具 (formats=${formatsLabel}):`,
        ...problems.map((problem) => `- ${problem}`),
        "修复：运行 pnpm prepare:runtime-assets 与 pnpm build 后重试，或确认目标平台依赖/工具已安装；可改用 --formats dir 产出解包目录。",
      ].join("\n"),
    );
  }
  if (targetPlatform.os !== "win32") {
    console.log(
      `[platform-preflight] ${targetPlatform.key} 前置资产/工具检查通过 formats=${resolvedFormats.join(",")}`,
    );
  }
  return { targetPlatform, problems: [], formats: resolvedFormats, signingPlan: effectiveSigningPlan };
}
