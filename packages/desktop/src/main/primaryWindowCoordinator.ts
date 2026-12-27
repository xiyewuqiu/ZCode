import type { StartupWindowBootstrap } from "./startupWorkspace.js";

interface WindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized?(): boolean;
  isRendererCrashed?(): boolean;
  webContents?: {
    isDestroyed?: () => boolean;
    isCrashed?: () => boolean;
    isLoadingMainFrame?: () => boolean;
  };
  reload(): void;
  restore?(): void;
  show(): void;
  focus?(): void;
}

interface PrimaryWindowCoordinatorDeps {
  listWindows(): WindowLike[];
  resolveStartupWindowBootstrap(): Promise<StartupWindowBootstrap>;
  createWindow(startupBootstrap: StartupWindowBootstrap): void;
  canCreateWindow?: (reason: string) => boolean;
  /** 最后一次关窗或 Host exit 可能发生在创建途中，解除单飞后交回 Main 复核。 */
  onCreateSettled?: () => void;
  logger: {
    info(message: string): void;
  };
}

export function createPrimaryWindowCoordinator(deps: PrimaryWindowCoordinatorDeps) {
  let pendingEnsurePromise: Promise<void> | null = null;

  const isLive = (win: WindowLike) => !win.isDestroyed() && !win.webContents?.isDestroyed?.();

  function revealExistingWindow(): boolean {
    let target: WindowLike | undefined;
    let crashed: WindowLike | undefined;
    for (const win of deps.listWindows()) {
      if (!isLive(win)) continue;
      if (win.isRendererCrashed?.() || win.webContents?.isCrashed?.()) {
        crashed ??= win;
        continue;
      }
      target = win;
      break;
    }

    if (!target) {
      if (!crashed || !isLive(crashed)) return false;
      // Renderer 崩溃不等于窗口或 Host 退出。destroy 会误触发最后关窗探测，
      // 甚至把重开路由交给另一台 Host；原窗 reload 只替换观察端口。
      target = crashed;
      if (!target.webContents?.isLoadingMainFrame?.()) {
        deps.logger.info("[primary-window] reloading crashed renderer in place");
        target.reload();
      }
    }
    // reload、restore、show 都可能同步触发关闭。不能把已退场的窗口当成恢复成功，
    // 也不能在它的后继窗口上继续执行旧实例的聚焦请求。
    if (!isLive(target)) return false;
    if (target.isMinimized?.()) target.restore?.();
    if (!isLive(target)) return false;
    if (!target.isVisible()) target.show();
    if (!isLive(target)) return false;
    target.focus?.();
    return isLive(target);
  }

  function ensurePrimaryWindow(reason: string): Promise<void> {
    if (pendingEnsurePromise) {
      deps.logger.info(`[primary-window] window creation already pending (${reason})`);
      return pendingEnsurePromise;
    }

    // 先发布单飞，再调用可能同步重入 activate 的原生窗口操作或启动目录确认框。
    // 解析期间即使最后一台保留 Host 退出，Main 也能看见正在进行的重开。
    pendingEnsurePromise = Promise.resolve()
      .then(async () => {
        if (deps.canCreateWindow && !deps.canCreateWindow(reason)) {
          deps.logger.info(`[primary-window] window creation blocked (${reason})`);
          return;
        }
        if (revealExistingWindow()) {
          deps.logger.info(`[primary-window] reused existing window (${reason})`);
          return;
        }

        deps.logger.info(`[primary-window] creating main window (${reason})`);
        const startupBootstrap = await deps.resolveStartupWindowBootstrap();
        // 解析期间可能已确认显式退出，不能在退出屏障快照之外创建新 Host。
        if (deps.canCreateWindow && !deps.canCreateWindow(reason)) return;
        if (revealExistingWindow()) {
          deps.logger.info(`[primary-window] window became available before create (${reason})`);
          return;
        }
        // 最后一次原生恢复调用也可能同步触发退出，提交前再核对一次门禁。
        if (deps.canCreateWindow && !deps.canCreateWindow(reason)) return;
        deps.createWindow(startupBootstrap);
      })
      .finally(() => {
        pendingEnsurePromise = null;
        deps.onCreateSettled?.();
      });
    return pendingEnsurePromise;
  }

  return {
    ensurePrimaryWindow,
    isCreatingWindow: () => pendingEnsurePromise !== null,
  };
}
