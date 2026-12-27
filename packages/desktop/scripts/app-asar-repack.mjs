import { access, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export const ASAR_UNPACK_NATIVE_GLOB = "*.{node,dll,dylib,exe,wasm}";

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function createAppAsarPackArgs({ sourceDir, destinationPath, targetPlatformKey }) {
  return [
    "pack",
    sourceDir,
    destinationPath,
    "--unpack",
    // Linux 的动态库可以带多段 ABI 版本。asar 用 matchBase 匹配，避免隐藏 TMPDIR 影响命中。
    targetPlatformKey.startsWith("linux-") ? `{${ASAR_UNPACK_NATIVE_GLOB},*.so,*.so.*}` : ASAR_UNPACK_NATIVE_GLOB,
    "--unpack-dir",
    // @electron/asar 按宿主 path.relative 的前缀匹配。Windows 目标还要解包输出 Worker 和枚举脚本。
    targetPlatformKey.startsWith("win32-")
      ? join("node_modules", "node-pty")
      : join("node_modules", "node-pty", "prebuilds", targetPlatformKey),
  ];
}

export async function replaceAppAsarFromStaging({
  sourceDir,
  appAsarPath,
  targetPlatformKey,
  runAsarCommand,
  verifyUnpacked,
}) {
  const candidateAsarPath = `${appAsarPath}.next`;
  const candidateUnpackedPath = `${candidateAsarPath}.unpacked`;
  const unpackedPath = `${appAsarPath}.unpacked`;

  await Promise.all([
    rm(candidateAsarPath, { force: true, recursive: true }),
    rm(candidateUnpackedPath, { force: true, recursive: true }),
  ]);

  try {
    await runAsarCommand(
      createAppAsarPackArgs({
        sourceDir,
        destinationPath: candidateAsarPath,
        targetPlatformKey,
      }),
    );

    if (!(await pathExists(candidateAsarPath)) || !(await pathExists(candidateUnpackedPath))) {
      // CI 的 TMPDIR 位于隐藏目录 `.tmp`。旧 glob 含 `**/`，@electron/asar 用绝对路径
      // 匹配时不会跨过隐藏目录，导致 native 被写回 asar，同时遗留旧 unpacked 形成物理双份。
      throw new Error(`重打包结果缺少 app.asar 或 app.asar.unpacked: ${candidateAsarPath}`);
    }

    // 仅有 sidecar 目录不能证明候选归档登记了每个动态 grammar；两者都校验通过前保留旧产物。
    await verifyUnpacked?.(candidateUnpackedPath, candidateAsarPath);
    // 先完整生成候选文件，再替换旧 archive 和 sidecar；不会把上一次打包的跨平台 native 留在 unpacked。
    await rm(unpackedPath, { force: true, recursive: true });
    await rename(candidateUnpackedPath, unpackedPath);
    await rm(appAsarPath, { force: true });
    await rename(candidateAsarPath, appAsarPath);
  } finally {
    await Promise.all([
      rm(candidateAsarPath, { force: true, recursive: true }),
      rm(candidateUnpackedPath, { force: true, recursive: true }),
    ]);
  }
}
