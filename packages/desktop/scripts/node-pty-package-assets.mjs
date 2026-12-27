import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { nodePtyTargetFiles } from "../../../apps/zcode-cli/packages/cli/scripts/terminal-runtime-assets.mjs";

const require = createRequire(import.meta.url);

export function resolveTargetNodePtyPrebuildSource({ desktopPackageRoot, targetPlatform }) {
  const platformKey = targetPlatform.key;
  if (targetPlatform.os === "linux") {
    const sourcePackageName = `@lydell/node-pty-${platformKey}`;
    try {
      return resolveSourceNodePtyPrebuildPath({
        sourcePackageName,
        platformKey,
        // 平台包由 @zcode/server 声明，非 hoist 布局不能只从 desktop 找。
        paths: [resolve(desktopPackageRoot, "../server"), desktopPackageRoot],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`缺少 ${sourcePackageName}，无法为 ${platformKey} 打包 node-pty: ${message}`);
    }
  }

  // macOS 的 node-pty 包自带 prebuilds/darwin-*；Windows 也直接使用自身 prebuild。
  // 打包前必须确认目标架构存在，避免生成缺少终端运行时的坏包。
  const nodePtyPackageRoot = dirname(
    require.resolve("node-pty/package.json", { paths: [desktopPackageRoot] }),
  );
  const binaryPath = resolve(nodePtyPackageRoot, "prebuilds", platformKey, "pty.node");
  if (!existsSync(binaryPath)) {
    throw new Error(`缺少 node-pty 预编译产物: ${binaryPath}`);
  }
  return binaryPath;
}

export function resolveTargetNodePtyPackageRoot({ desktopPackageRoot, targetPlatform }) {
  // Linux 的平台包与官方包 resize 参数不兼容。必须用同一来源的 JS、清单和 native，
  // 不能回写共享 node_modules，更不能拿上一次构建残留的 pty.node 配另一版 JS。
  const binary = resolveTargetNodePtyPrebuildSource({ desktopPackageRoot, targetPlatform });
  const root = resolve(dirname(binary), "../..");
  for (const file of ["package.json", "lib/index.js", ...nodePtyTargetFiles(targetPlatform.key)]) {
    if (!existsSync(resolve(root, file))) throw new Error(`缺少 node-pty 运行时: ${root}/${file}`);
  }
  return root;
}

// 官方 node-pty 1.1.0 只替换 node_modules.asar，枚举进程甚至直接使用 __dirname。
// electron-builder 的归档名是 app.asar；只解包不会改变父模块看到的虚拟路径。
// 只改暂存副本中这两个启动点，保留其他路径以及上游已有的 node_modules.asar 处理。
export function unpackWindowsPtyChildPath(source, file) {
  if (!source.includes("__dirname")) throw new Error(`node-pty 子进程入口路径已变化: ${file}`);
  return source.replace("__dirname", () =>
    String.raw`__dirname.replace(/([\\/])app\.asar(?=[\\/]node_modules[\\/]node-pty[\\/]lib$)/, '$1app.asar.unpacked')`,
  );
}

export function resolveSourceNodePtyPrebuildPath({ sourcePackageName, platformKey, paths }) {
  const sourcePackageEntry = require.resolve(sourcePackageName, { paths });
  let currentDir = dirname(sourcePackageEntry);

  while (currentDir !== dirname(currentDir)) {
    const candidatePath = resolve(currentDir, "prebuilds", platformKey, "pty.node");
    if (existsSync(candidatePath)) return candidatePath;

    currentDir = dirname(currentDir);
  }

  // @lydell/node-pty-linux-* 通过 package exports 只暴露 lib/index.js，
  // 不能再解析 package.json。这里从公开入口向上寻找 prebuilds，兼容 exports 限制。
  throw new Error(
    `缺少 node-pty 预编译产物: ${sourcePackageName}/prebuilds/${platformKey}/pty.node`,
  );
}

export function resolvePackagedNodePtyPrebuildPath({ resourcesDir, platformKey }) {
  return resolve(
    resourcesDir,
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
    "prebuilds",
    platformKey,
    "pty.node",
  );
}
