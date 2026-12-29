import { chmodSync, statSync } from "node:fs";
import process from "node:process";

/** 解析 `--name=value` 或 `--name value` 形式的 CLI 选项。 */
export function readOption(name, argv = process.argv) {
  const prefix = `--${name}=`;
  const inline = argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** 缓存命中但可执行位缺失时修复 Unix 权限；Windows 不处理。 */
export function ensureCachedBinaryExecutable(binaryPath, targetPlatform) {
  if (process.platform === "win32" || targetPlatform === "win32") return;
  if ((statSync(binaryPath).mode & 0o111) !== 0) return;

  // 修复原因（2026-12-29）：缓存元数据只校验内容，不能让意外丢失的 Unix 可执行权限随 skip 流程继续传递。
  chmodSync(binaryPath, 0o755);
}
