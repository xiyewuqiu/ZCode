#!/usr/bin/env node
// 独立的平台打包前置校验入口：不启动 electron-builder，只列出缺失资产。
// 用法：pnpm --filter @zcode/desktop preflight:platform -- --os linux --arch x64
import process from "node:process";
import { pathToFileURL } from "node:url";
import { resolveTargetPlatform } from "./target-platform.mjs";
import { runPlatformPackagePreflight } from "./platform-package-assets.mjs";

function parseArgs(argv) {
  let os = process.env.ZCODE_TARGET_OS;
  let arch = process.env.ZCODE_TARGET_ARCH;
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
    } else if (arg === "-h" || arg === "--help") {
      console.log(`平台打包前置校验（macOS / Linux）
用法:
  pnpm --filter @zcode/desktop preflight:platform -- --os mac --arch arm64
  pnpm --filter @zcode/desktop preflight:platform -- --os linux --arch x64`);
      process.exit(0);
    } else {
      throw new Error(`不支持的参数: ${arg}`);
    }
  }
  return { os, arch };
}

const entryHref = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (entryHref === import.meta.url) {
  try {
    const { os, arch } = parseArgs(process.argv.slice(2));
    const targetPlatform = resolveTargetPlatform({ os, arch });
    runPlatformPackagePreflight({ targetPlatform });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
