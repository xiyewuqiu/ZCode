// macOS / Linux 打包格式解析与前置工具检查。
//
// 唯一事实源：默认格式、可接受别名、各格式产物文件名与所需系统工具都在这里，
// 避免 electron-builder.config.js、bundle.mjs、preflight 与 CI workflow 各自维护一份。
// Windows 流程不受影响：resolvePackageFormats 对 win32 始终返回空数组。
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import process from "node:process";

export const MAC_PACKAGE_FORMATS = Object.freeze(["dmg", "zip", "dir"]);
export const LINUX_PACKAGE_FORMATS = Object.freeze(["AppImage", "deb", "dir"]);
export const DEFAULT_MAC_PACKAGE_FORMATS = Object.freeze(["dmg", "zip"]);
export const DEFAULT_LINUX_PACKAGE_FORMATS = Object.freeze(["AppImage", "deb"]);

const FORMAT_ALIASES = new Map([
  ["dmg", "dmg"],
  ["zip", "zip"],
  ["dir", "dir"],
  ["unpacked", "dir"],
  ["appimage", "AppImage"],
  ["deb", "deb"],
]);

function normalizeTargetOs(os) {
  const value = String(os ?? "").toLowerCase();
  if (value === "mac" || value === "macos" || value === "darwin" || value === "osx") {
    return "darwin";
  }
  if (value === "win" || value === "windows" || value === "win32") {
    return "win32";
  }
  if (value === "linux") {
    return "linux";
  }
  throw new Error(`Unsupported target OS for package formats: ${os}`);
}

export function resolveAllowedPackageFormats(os) {
  const targetOs = normalizeTargetOs(os);
  if (targetOs === "darwin") return MAC_PACKAGE_FORMATS;
  if (targetOs === "linux") return LINUX_PACKAGE_FORMATS;
  return Object.freeze([]);
}

export function resolveDefaultPackageFormats(os) {
  const targetOs = normalizeTargetOs(os);
  if (targetOs === "darwin") return [...DEFAULT_MAC_PACKAGE_FORMATS];
  if (targetOs === "linux") return [...DEFAULT_LINUX_PACKAGE_FORMATS];
  return [];
}

function normalizeFormatToken(token) {
  const normalized = FORMAT_ALIASES.get(token.trim().toLowerCase());
  if (!normalized) {
    throw new Error(`不支持的产物格式: ${token}`);
  }
  return normalized;
}

/**
 * 解析用户传入的格式列表（逗号分隔或数组），并校验目标平台是否支持。
 * 返回 canonical 格式名（Linux AppImage 保持大写）并去重、保持输入顺序。
 */
export function parsePackageFormatsForOs({ os, raw }) {
  const targetOs = normalizeTargetOs(os);
  if (targetOs === "win32") {
    return [];
  }

  const tokens = Array.isArray(raw)
    ? raw.map((item) => String(item))
    : String(raw ?? "").split(",");
  const nonEmptyTokens = tokens.map((token) => token.trim()).filter(Boolean);
  if (nonEmptyTokens.length === 0) {
    return resolveDefaultPackageFormats(targetOs);
  }

  const allowed = resolveAllowedPackageFormats(targetOs);
  const allowedByLower = new Map(allowed.map((format) => [format.toLowerCase(), format]));
  const formats = [];
  for (const token of nonEmptyTokens) {
    const normalized = normalizeFormatToken(token);
    const canonical = allowedByLower.get(normalized.toLowerCase());
    if (!canonical) {
      throw new Error(
        `目标平台 ${targetOs} 不支持产物格式 ${token}（可选: ${allowed.join(", ")}）`,
      );
    }
    if (!formats.includes(canonical)) {
      formats.push(canonical);
    }
  }
  return formats;
}

export function resolvePackageFormats({
  os,
  raw,
  env = process.env,
}) {
  const effectiveRaw = raw ?? env.ZCODE_PACKAGE_FORMATS ?? "";
  return parsePackageFormatsForOs({ os, raw: effectiveRaw });
}

/**
 * electron-builder 的 target 数组。Windows 保持现状，由调用方继续写死 ["dir"]。
 */
export function resolveElectronBuilderTargetsForFormats(formats) {
  return [...formats];
}

export function resolvePackageArtifactExtension(os, format) {
  const targetOs = normalizeTargetOs(os);
  if (targetOs === "darwin") {
    if (format === "dmg") return "dmg";
    if (format === "zip") return "zip";
  }
  if (targetOs === "linux") {
    if (format === "AppImage") return "AppImage";
    if (format === "deb") return "deb";
  }
  return null;
}

export function resolveExpectedPackageArtifactFileName({
  os,
  arch,
  format,
  productName,
  version,
  envSuffix = "",
}) {
  const extension = resolvePackageArtifactExtension(os, format);
  if (!extension) {
    return null;
  }
  const platformName = normalizeTargetOs(os) === "darwin" ? "mac" : "linux";
  return `${productName}-${version}-${platformName}-${arch}${envSuffix}.${extension}`;
}

export function resolveExpectedPackageArtifactFileNames({
  os,
  arch,
  formats,
  productName,
  version,
  envSuffix = "",
}) {
  return formats
    .map((format) =>
      resolveExpectedPackageArtifactFileName({
        os,
        arch,
        format,
        productName,
        version,
        envSuffix,
      }),
    )
    .filter(Boolean);
}

/**
 * 在 PATH 中查找命令。只用于打包前置校验，不执行命令、不下载任何东西。
 */
export function isCommandOnPath(command, env = process.env, hostPlatform = process.platform) {
  const pathValue = env.PATH ?? env.Path ?? "";
  const pathDirs = pathValue.split(delimiter).filter(Boolean);
  const extensions =
    hostPlatform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((extension) => extension.trim())
          .filter(Boolean)
      : [""];

  for (const dir of pathDirs) {
    for (const extension of extensions) {
      const candidate = resolve(dir, `${command}${extension}`);
      if (!existsSync(candidate)) {
        continue;
      }
      try {
        if (!statSync(candidate).isFile()) {
          continue;
        }
        if (hostPlatform !== "win32") {
          accessSync(candidate, constants.X_OK);
        }
        return true;
      } catch {
        // 没有执行权限的候选继续找下一个。
      }
    }
  }
  return false;
}

function resolveAppImageHostToolDir(hostPlatform, hostArch) {
  if (hostPlatform === "linux") {
    const normalizedArch =
      hostArch === "arm64" ? "arm64" : hostArch === "ia32" || hostArch === "x86" ? "ia32" : "x64";
    return `linux-${normalizedArch}`;
  }
  return "darwin";
}

/**
 * 检查所选格式依赖的平台工具/资产。
 * - dmg/zip 依赖 macOS 自带命令（hdiutil / ditto）；
 * - deb/AppImage 默认由 electron-builder 下载自带的 fpm / appimage 工具集（不是新增 npm 依赖），
 *   只有显式覆盖路径/系统工具时才检查本地文件是否齐全；
 * - 其他缺失资产（构建产物、agent、图标等）由 platform-package-assets.mjs 统一聚合。
 */
export function collectPackageToolProblems({
  os,
  formats,
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
  commandExists = (command) => isCommandOnPath(command, env, hostPlatform),
}) {
  const targetOs = normalizeTargetOs(os);
  const problems = [];
  if (targetOs === "win32") {
    return problems;
  }

  if (targetOs === "darwin") {
    if (formats.includes("dmg") && !commandExists("hdiutil")) {
      problems.push("macOS dmg 目标缺少系统工具 hdiutil（需在 macOS 宿主执行）");
    }
    if (formats.includes("zip") && !commandExists("ditto")) {
      problems.push("macOS zip 目标缺少系统工具 ditto（需在 macOS 宿主执行）");
    }
    return problems;
  }

  if (formats.includes("AppImage")) {
    const overridePath = env.APPIMAGE_TOOLS_PATH?.trim();
    if (overridePath) {
      const toolDir = resolve(overridePath);
      const candidates = [
        resolve(toolDir, "mksquashfs"),
        resolve(toolDir, resolveAppImageHostToolDir(hostPlatform, hostArch), "mksquashfs"),
      ];
      if (!existsSync(toolDir)) {
        problems.push(`APPIMAGE_TOOLS_PATH 指向的目录不存在: ${toolDir}`);
      } else if (!candidates.some((candidate) => existsSync(candidate))) {
        problems.push(
          `APPIMAGE_TOOLS_PATH 缺少 mksquashfs（已检查: ${candidates.join(", ")}）`,
        );
      }
    }
  }

  if (formats.includes("deb")) {
    const customFpmPath = env.CUSTOM_FPM_PATH?.trim();
    if (customFpmPath) {
      if (!existsSync(customFpmPath)) {
        problems.push(`CUSTOM_FPM_PATH 指向的 fpm 不存在: ${customFpmPath}`);
      }
    } else if (env.USE_SYSTEM_FPM === "true" && !commandExists("fpm")) {
      problems.push("USE_SYSTEM_FPM=true 但 PATH 中找不到 fpm");
    }
  }

  return problems;
}
