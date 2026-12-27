// 仅供发行工具使用。SEA 以 win-* 表示 Windows，Node 和 npm 的资源名使用 win32-*。
import { stat } from "node:fs/promises";
import { normalizeTarget, targetParts } from "./sea-targets.mjs";

function nodePlatformKey(target) {
  const { releasePlatform, arch } = targetParts(normalizeTarget(target));
  return `${releasePlatform === "win" ? "win32" : releasePlatform}-${arch}`;
}

// PTY 的 Worker、控制台枚举进程和原生库均由路径动态加载，不能只看入口 import 图。
export function nodePtyTargetFiles(target) {
  const key = nodePlatformKey(target);
  const prebuild = `prebuilds/${key}`;
  const files = [`${prebuild}/pty.node`];
  if (key.startsWith("darwin-")) files.push(`${prebuild}/spawn-helper`);
  if (key.startsWith("win32-")) {
    files.push(
      "lib/windowsPtyAgent.js",
      "lib/windowsConoutConnection.js",
      "lib/worker/conoutSocketWorker.js",
      "lib/shared/conout.js",
      "lib/conpty_console_list_agent.js",
      "lib/utils.js",
      `${prebuild}/conpty.node`,
      `${prebuild}/conpty_console_list.node`,
      `${prebuild}/conpty/conpty.dll`,
      `${prebuild}/conpty/OpenConsole.exe`,
      `${prebuild}/winpty.dll`,
      `${prebuild}/winpty-agent.exe`,
    );
  }
  return files;
}

export const opentuiNativePackageForTarget = (target) => `@mbears/opentui-core-${nodePlatformKey(target)}`;
export const koffiTripletForTarget = (target) => nodePlatformKey(target).replace("-", "_");

export function unsafePointerNativePath(target) {
  const key = nodePlatformKey(target);
  const suffix = key.startsWith("linux-") ? ".glibc.node" : ".node";
  return `prebuilds/${key}/unsafe-pointer${suffix}`;
}

// Node 22 的 OpenTUI 通过运行时拼接加载原生库、FFI 和独立解析 Worker；
// 它们即使声明成 optional，也不能在目标包中缺失。校验交付路径而不是构建机 require。
export async function verifyTuiRuntimeAssets(target, resolveFile) {
  const { releasePlatform } = targetParts(normalizeTarget(target));
  const native = opentuiNativePackageForTarget(target);
  const library = { win: "opentui.dll", darwin: "libopentui.dylib", linux: "libopentui.so" }[releasePlatform];
  const paths = [
    "@zcode/tui/package.json",
    "@zcode/tui/dist/index.js",
    "@mbears/opentui-core/index.js",
    "@mbears/opentui-core/parser.worker.js",
    `${native}/index.js`,
    `${native}/${library}`,
    "web-tree-sitter/tree-sitter.wasm",
    "koffi/index.js",
    `koffi/build/koffi/${koffiTripletForTarget(target)}/koffi.node`,
    "unsafe-pointer/index.js",
    // unsafe-pointer 只把 __dirname 交给 node-gyp-build，缺失加载器也无法使用 prebuild。
    "node-gyp-build/index.js",
    "node-gyp-build/node-gyp-build.js",
    `unsafe-pointer/${unsafePointerNativePath(target)}`,
  ];
  for (const path of paths) {
    const asset = `node_modules/${path}`;
    const source = resolveFile(asset);
    const info = source && (await stat(source));
    if (!info || !info.isFile() || !info.size) throw new Error(`Missing TUI runtime for ${target}: ${asset}`);
  }
}
