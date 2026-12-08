import { flushMainCompileCache } from "./mainCompileCache.js";
import { flushMainLogsSync } from "./logger.js";

/**
 * 立即退出（app.exit）前唯一的状态刷盘入口。
 *
 * 正常退出走 before-quit → prepareAppQuit 的异步屏障；但更新安装失败恢复、dev 更新重启、
 * renderer 崩溃重启等路径会直接 app.exit(0)，既不派发 before-quit/will-quit，也不保证
 * Node 的退出钩子执行。那些路径至少要保证日志队列与 V8 编译缓存落盘，否则崩溃现场的最后
 * 几行日志会丢，更新后的首次冷启动也拿不到缓存收益。
 *
 * 写入量受 logger 队列上限（64KB）约束，同步调用不会放大退出延迟。
 */
export function flushMainShutdownStateSync(): void {
  flushMainLogsSync();
  flushMainCompileCache();
}
