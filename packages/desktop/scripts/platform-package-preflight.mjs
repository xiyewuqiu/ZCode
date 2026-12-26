#!/usr/bin/env node
// 独立的平台打包前置校验入口：不启动 electron-builder，只列出缺失资产与工具。
// 用法：pnpm --filter @zcode/desktop preflight:platform -- --os linux --arch x64 --formats AppImage,deb
import process from "node:process";
import { pathToFileURL } from "node:url";
import { resolveTargetPlatform } from "./target-platform.mjs";
import { runPlatformPackagePreflight } from "./platform-package-assets.mjs";

function parseArgs(argv) {
  let os = process.env.ZCODE_TARGET_OS;
  let arch = process.env.ZCODE_TARGET_ARCH;
  let formats = process.env.ZCODE_PACKAGE_FORMATS;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--os" || arg === "-o") {
      os = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--os=")) {
      os = arg.slice("--os=".length);
    } else if (arg === "--arch" || arg === "-a") {
      arch = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--arch=")) {
      arch = arg.slice("--arch=".length);
    } else if (arg === "--formats" || arg === "-f") {
      formats = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--formats=")) {
      formats = arg.slice("--formats=".length);
    } else if (arg === "-h" || arg === "--help") {
      console.log(`平台打包前置校验（macOS / Linux）
用法:
  pnpm --filter @zcode/desktop preflight:platform -- --os mac --arch arm64
  pnpm --filter @zcode/desktop preflight:platform -- --os mac --arch arm64 --formats dmg,zip
  pnpm --filter @zcode/desktop preflight:platform -- --os linux --arch x64 --formats AppImage,deb

参数:
  --os, -o <mac|linux>             目标系统（默认取 ZCODE_TARGET_OS 或当前宿主）
  --arch, -a <x64|arm64>           目标架构（默认取 ZCODE_TARGET_ARCH 或当前宿主）
  --formats, -f <format,...>       产物格式；默认 mac=dmg,zip、linux=AppImage,deb；可选 dir 降级
  -h, --help                       查看帮助

环境变量:
  ZCODE_PACKAGE_FORMATS            与 --formats 等价
  CSC_LINK / CSC_KEY_PASSWORD      macOS 签名凭据（仅判断是否设置，不输出值）
  APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID  macOS 公证凭据（同上）`);
      process.exit(0);
    } else {
      throw new Error(`不支持的参数: ${arg}`);
    }
  }
  return { os, arch, formats };
}

const entryHref = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (entryHref === import.meta.url) {
  try {
    const { os, arch, formats } = parseArgs(process.argv.slice(2));
    const targetPlatform = resolveTargetPlatform({ os, arch });
    runPlatformPackagePreflight({ targetPlatform, formats });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
