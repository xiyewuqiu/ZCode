#!/usr/bin/env node

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";
import { getBuildMetadata } from "./build-metadata.mjs";
import {
  resolveDesktopArtifactSuffix,
  resolveDesktopProductIdentity,
} from "./desktop-product-identity.mjs";

const desktopRoot = resolve(import.meta.dirname, "..");
const DEFAULT_LOCAL_ISCC_PATH = "D:\\Application\\DailyUse\\Inno Setup 6\\ISCC.exe";

const KNOWN_ISCC_CANDIDATES = [
  DEFAULT_LOCAL_ISCC_PATH,
  "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
  "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
];

/**
 * 解析 Inno Setup 命令行编译器 ISCC.exe 路径。
 * 优先级：环境变量 INNO_SETUP_ISCC > 本机默认安装路径 > 常见系统安装目录 > PATH 中的 iscc。
 */
export function resolveInnoSetupCompiler(env = process.env) {
  const explicitPath = env.INNO_SETUP_ISCC?.trim();
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      throw new Error(`INNO_SETUP_ISCC 指向的 ISCC.exe 不存在: ${explicitPath}`);
    }
    return explicitPath;
  }

  const localAppData = env.LOCALAPPDATA?.trim();
  const candidates = [
    ...KNOWN_ISCC_CANDIDATES,
    ...(localAppData ? [join(localAppData, "Programs", "Inno Setup 6", "ISCC.exe")] : []),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return "iscc";
}

export function resolveUnpackedDir({ distDir, arch }) {
  const folder = arch === "arm64" ? "win-arm64-unpacked" : "win-unpacked";
  return resolve(desktopRoot, distDir, folder);
}

export function resolveInnoInstallerArtifactName({
  productName,
  version,
  arch,
  envSuffix = "",
}) {
  return `${productName}-${version}-win-${arch}${envSuffix}`;
}

export function buildInnoInstaller({
  arch = "x64",
  distDir = process.env.ZCODE_DESKTOP_DIST_DIR || "dist",
  compression = process.env.ZCODE_INNO_COMPRESSION || "lzma2/fast",
  dryRun = false,
  env = process.env,
} = {}) {
  const effectiveEnv = {
    ...env,
    ZCODE_ENV: env.ZCODE_ENV?.trim() || "production",
  };
  const isccPath = resolveInnoSetupCompiler(effectiveEnv);
  const buildMetadata = getBuildMetadata();
  const identity = resolveDesktopProductIdentity(effectiveEnv);
  const envSuffix = resolveDesktopArtifactSuffix(effectiveEnv);

  const issScriptPath = resolve(desktopRoot, "build", "installer.iss");
  const iconPath = resolve(desktopRoot, "build", "icon_installer.ico");
  const sourceDir = resolveUnpackedDir({ distDir, arch });
  const outputDir = resolve(desktopRoot, distDir);
  const outputBaseFilename = resolveInnoInstallerArtifactName({
    productName: identity.productName,
    version: buildMetadata.appVersion,
    arch,
    envSuffix,
  });

  if (!dryRun && !existsSync(sourceDir)) {
    throw new Error(
      `未找到 Windows 解包目录 ${sourceDir}，请先执行 electron-builder --win --dir 生成应用目录。`,
    );
  }

  const hasChineseSimplified =
    isccPath !== "iscc" &&
    existsSync(join(dirname(isccPath), "Languages", "ChineseSimplified.isl"));

  const args = [
    `/DAppName=${identity.productName}`,
    `/DAppVersion=${buildMetadata.appVersion}`,
    `/DAppId=${identity.appId}`,
    `/DAppExeName=${identity.productName}.exe`,
    `/DAppArch=${arch}`,
    `/DSourceDir=${sourceDir}`,
    `/DOutputDir=${outputDir}`,
    `/DOutputBaseFilename=${outputBaseFilename}`,
    `/DSetupIconFile=${iconPath}`,
    `/DCompressionLevel=${compression}`,
    ...(hasChineseSimplified ? ["/DHasChineseSimplified=1"] : []),
    issScriptPath,
  ];

  console.log(`[inno] > "${isccPath}" ${args.join(" ")}`);
  if (dryRun) {
    return resolve(outputDir, `${outputBaseFilename}.exe`);
  }

  runCommand(isccPath, args, {
    cwd: desktopRoot,
    env,
  });

  const artifactPath = resolve(outputDir, `${outputBaseFilename}.exe`);
  if (!existsSync(artifactPath)) {
    throw new Error(`Inno Setup 编译完成，但未找到预期安装包: ${artifactPath}`);
  }
  console.log(`[inno] built installer: ${artifactPath}`);
  return artifactPath;
}

function parseCliArgs(argv) {
  let arch = process.env.ZCODE_TARGET_ARCH || "x64";
  let compression = process.env.ZCODE_INNO_COMPRESSION || "lzma2/fast";
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--arch" || arg === "-a") {
      arch = argv[i + 1] ?? arch;
      i += 1;
    } else if (arg.startsWith("--arch=")) {
      arch = arg.slice("--arch=".length);
    } else if (arg === "--compression") {
      compression = argv[i + 1] ?? compression;
      i += 1;
    } else if (arg.startsWith("--compression=")) {
      compression = arg.slice("--compression=".length);
    }
  }

  return { arch, compression, dryRun };
}

const entryHref = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (entryHref === import.meta.url) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    buildInnoInstaller(options);
  } catch (error) {
    console.error(`[inno] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
