import { logger } from "./logger.js";
import { initializeCrashCapture, type CrashCapturePaths } from "./desktopCrashCapture.js";

// 须先由 desktopEarlyDataBaseDirBootstrap 注入 dataBaseDir，再配置纯本地 crashDumps（不启用远端上报）。
export const crashCapturePaths: CrashCapturePaths = initializeCrashCapture(logger, false);
