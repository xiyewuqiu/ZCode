import { app } from "electron";
import { enableCompileCache, flushCompileCache } from "node:module";
import { join } from "node:path";

// 这个模块会被 bootstrap.ts 在加载 main 入口之前引入，必须保持"零重依赖"：
// 只允许 electron / node:module / node:path，不能 import @zcode/shared、@zcode/services 或 logger，
// 否则那些模块会在启用编译缓存之前就被编译，本次启动的缓存收益直接消失。

let compileCacheDirectory: string | undefined;
let compileCacheEnabled = false;

/**
 * 启用 V8 模块编译缓存（Node 22.8+）。Electron/Node 会把各模块的 code cache 落到
 * `<userData>/compile-cache`，后续冷启动可省掉大 bundle（main/services 依赖图）的解析编译时间。
 *
 * 目录在这里按"显式覆盖 → Electron 默认 userData"解析：bootstrap 早于 desktopRuntimeEnv 设置
 * 最终 userData，而编译缓存只需要一个可持久化的稳定目录，内容按源文件路径 + V8 版本寻址，
 * 不参与任何业务状态，因此不与 userData 的最终落点强绑定。
 */
export function enableMainCompileCache(): string | undefined {
  if (compileCacheEnabled) {
    return compileCacheDirectory;
  }
  compileCacheEnabled = true;
  const userDataOverride = process.env.ZCODE_DESKTOP_USER_DATA_DIR?.trim();
  const directory = join(userDataOverride || app.getPath("userData"), "compile-cache");
  try {
    // 传目录字符串（Node 22.8 起的入参形式）；失败时 status/directory 为空，
    // 编译缓存关闭不影响正确性，静默退化即可。NODE_DISABLE_COMPILE_CACHE=1 同样落到这里，
    // 因而子进程不会拿到一个被显式禁用的目录。
    compileCacheDirectory = enableCompileCache(directory).directory;
  } catch {
    compileCacheDirectory = undefined;
  }
  return compileCacheDirectory;
}

/**
 * 子进程（Host / scheduler / extension-host / preinstalled-tools）没有自己的 bootstrap，
 * 通过 NODE_COMPILE_CACHE 继承同一目录；未成功启用时返回 undefined，避免下发无效路径。
 */
export function resolveChildProcessCompileCacheDir(): string | undefined {
  return compileCacheDirectory;
}

/**
 * `app.exit()` 不会走 before-quit/will-quit，也可能跳过 Node 的退出清理，
 * 因此所有显式退出点都要同步刷一次，保证上一次启动攒下的 code cache 真正落盘。
 */
export function flushMainCompileCache(): void {
  if (!compileCacheDirectory) {
    return;
  }
  try {
    flushCompileCache();
  } catch {
    // 刷新失败等价于缓存未命中，不影响退出。
  }
}
