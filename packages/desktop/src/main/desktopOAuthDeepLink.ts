/* oxlint-disable eslint(max-lines) -- Deep Link 路由必须在同一模块内保持协议校验和投递原子性。 */
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { app, BrowserWindow, dialog } from "electron";
import type { WebContents } from "electron";
import { type Locale, PlatformChannels } from "@zcode/shared";
import {
  extractWorkspaceOpenPath,
  isWorkspaceOpenUrl,
} from "./desktopDeepLinkUrl.js";

interface DeepLinkWorkspaceGateOptions {
  canOpenWorkspace?: (workspacePath: string) => boolean;
  confirmationCopy?: ExternalWorkspaceOpenDialogCopy;
  onWorkspaceOpenBlocked?: (workspacePath: string) => void;
  /** 业务窗口解析器；必须排除 CUA indicator 等 Main 辅助窗口。 */
  resolveApplicationWindow?: () => BrowserWindow | null;
}

export interface ExternalWorkspaceOpenDialogCopy {
  buttons: [string, string];
  title: string;
  message: string;
  detail: (path: string) => string;
}

const rendererReadyWebContentsIds = new Set<number>();
let pendingOpenWorkspaceRequest: {
  path: string;
  targetWebContentsId?: number;
} | null = null;
// 「用 ZCode 打开」的附件：目标窗口 renderer 未就绪时先存着，ready 后投递。
// 按目标窗口分开存：多个打开请求各自绑定事件到达时的窗口，不能合并成一个目标。
const pendingOpenAttachmentRequests: { paths: string[]; targetWebContentsId?: number }[] = [];

function focusDeepLinkTargetWindow(targetWindow: BrowserWindow): void {
  // open-url / deep-link 回调只会把 URL 投递给当前实例，不会自动把窗口带回前台。
  // 这里在路由成功后显式激活并聚焦目标窗口。
  if (targetWindow.isMinimized()) {
    targetWindow.restore();
  }

  if (!targetWindow.isVisible()) {
    targetWindow.show();
  }

  targetWindow.focus();
}

export function isValidLocalWorkspaceDirectory(path: string): boolean {
  if (!path || path.includes("\0") || isNetworkWorkspacePath(path) || !isAbsolute(path)) {
    return false;
  }

  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isNetworkWorkspacePath(path: string): boolean {
  // 仅当原路径以 // 或 \\ 开头时规范化后才会以 \\ 开头；
  // 单 / 的 Unix 绝对路径不会被误判为 UNC 网络路径。
  const normalized = path.replace(/\//gu, "\\");
  return normalized.startsWith("\\\\") || /^\\\\\?\\UNC\\/iu.test(normalized);
}

export function resolveExternalWorkspaceOpenDialogCopy(
  locale: Locale,
): ExternalWorkspaceOpenDialogCopy {
  // TODO(i18n): 新增 Locale 时把这里收敛成完整 Record<Locale, ...>，
  // 避免未覆盖语言静默回退英文。
  if (locale === "zh-CN") {
    return {
      buttons: ["打开文件夹", "取消"],
      title: "打开外部 ZCode 链接？",
      message: "是否在 ZCode 中打开此文件夹？",
      detail: (path) => `${path}\n\n只打开你信任来源的文件夹。项目设置可能影响 agent runtime。`,
    };
  }

  return {
    buttons: ["Open folder", "Cancel"],
    title: "Open external ZCode link?",
    message: "Open this folder in ZCode?",
    detail: (path) =>
      `${path}\n\nOnly open folders from sources you trust. Project settings may affect the agent runtime.`,
  };
}

export function confirmExternalWorkspaceOpen(
  path: string,
  logger: { warn: (...args: unknown[]) => void },
  parentWindow: BrowserWindow | null,
  copy: ExternalWorkspaceOpenDialogCopy = resolveExternalWorkspaceOpenDialogCopy("en-US"),
): boolean {
  const options = {
    type: "warning" as const,
    buttons: copy.buttons,
    defaultId: 1,
    cancelId: 1,
    title: copy.title,
    message: copy.message,
    detail: copy.detail(path),
    noLink: true,
  };
  const response = parentWindow
    ? dialog.showMessageBoxSync(parentWindow, options)
    : dialog.showMessageBoxSync(options);
  const confirmed = response === 0;
  if (!confirmed) {
    logger.warn("[deep-link] 用户取消打开外部链接工作区", { path });
  }
  return confirmed;
}

export function handleOpenWorkspacePath(
  path: string,
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void },
  options: {
    allowWithoutReadyWindow?: boolean;
    resolveApplicationWindow?: () => BrowserWindow | null;
  } = {},
): boolean {
  if (!isValidLocalWorkspaceDirectory(path)) {
    logger.warn("[deep-link] 打开工作区路径无效，已忽略", { path });
    return false;
  }

  const targetWindow = options.resolveApplicationWindow
    ? options.resolveApplicationWindow()
    : (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null);
  if (targetWindow) {
    const targetWebContentsId = targetWindow.webContents.id;
    if (!rendererReadyWebContentsIds.has(targetWebContentsId)) {
      pendingOpenWorkspaceRequest = {
        path,
        targetWebContentsId,
      };
      focusDeepLinkTargetWindow(targetWindow);
      // 冷启动 argv deep link 会在主窗口创建后、renderer 注册
      // onOpenWorkspacePath 之前到达。此时直接 webContents.send 会丢 IPC，
      // 必须等 renderer 主动上报 ready 后再投递目录路径。
      logger.warn("[deep-link] 工作区打开请求命中未就绪窗口，先缓存等待 renderer ready", {
        windowId: targetWebContentsId,
        path,
      });
      return true;
    }

    targetWindow.webContents.send(PlatformChannels.OpenWorkspacePath, path);
    focusDeepLinkTargetWindow(targetWindow);
    logger.info("[deep-link] 工作区打开请求路由成功", {
      windowId: targetWebContentsId,
      path,
    });
    return true;
  }

  if (!options.allowWithoutReadyWindow) {
    logger.warn("[deep-link] 工作区打开请求暂未命中窗口，已忽略", { path });
    return false;
  }

  pendingOpenWorkspaceRequest = { path };
  logger.warn("[deep-link] 工作区打开请求暂未命中窗口，先缓存等待 renderer ready", { path });
  return false;
}

function queueOpenAttachmentPaths(paths: string[], targetWebContentsId?: number): void {
  const existing = pendingOpenAttachmentRequests.find(
    (request) => request.targetWebContentsId === targetWebContentsId,
  );
  if (!existing) {
    pendingOpenAttachmentRequests.push({ paths: [...paths], targetWebContentsId });
    return;
  }
  for (const path of paths) {
    if (!existing.paths.includes(path)) existing.paths.push(path);
  }
}

/**
 * 系统「用 ZCode 打开」传来的文件：校验是本机普通文件后交给 renderer，
 * 由当前聚焦会话的输入框按本地路径加成附件（不发送）。见 docs/desktop/open-file-with-zcode.md。
 */
export async function handleOpenAttachmentPaths(
  paths: readonly string[],
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void },
  options: {
    resolveApplicationWindow: () => BrowserWindow | null;
    /** 授权本地预览协议读这个文件，返回规范路径（realpath）。 */
    authorizePreviewPath: (path: string) => Promise<string>;
  },
): Promise<void> {
  // 评审 CR-01（第三轮）：目标窗口必须在事件到达时就定下来。原来等异步 stat / 授权完成后才取，
  // 期间用户切换了 ZCode 窗口或又打开一个文件，附件会进到后来聚焦的窗口。
  const targetWindow = options.resolveApplicationWindow();
  const files: string[] = [];
  for (const path of paths) {
    if (!path || path.includes("\0") || isNetworkWorkspacePath(path) || !isAbsolute(path)) {
      logger.warn("[open-file] 附件路径无效，已忽略", { ext: extname(path) });
      continue;
    }
    const isFile = await stat(path).then(
      (info) => info.isFile(),
      () => false,
    );
    if (isFile) {
      // 只按路径加的附件没有预览地址，图片没有缩略图、点开预览失败；这里先授权本地预览协议，
      // 界面用返回的规范路径生成预览地址（和编辑态本地视频同一个协议）。
      const previewPath = await options.authorizePreviewPath(path).catch(() => null);
      if (previewPath) files.push(previewPath);
      else logger.warn("[open-file] 附件预览授权失败，已忽略", { ext: extname(path) });
    } else {
      logger.warn("[open-file] 附件不是可读的本机文件，已忽略", { ext: extname(path) });
    }
  }
  if (files.length === 0) return;

  // 校验期间目标窗口被关掉时，交给下一个 ready 的窗口，不丢用户打开的文件。
  const liveTarget = targetWindow && !targetWindow.isDestroyed() ? targetWindow : null;
  if (!liveTarget || !rendererReadyWebContentsIds.has(liveTarget.webContents.id)) {
    // 冷启动时文件比窗口先到（macOS open-file 甚至早于 ready）；直接 send 会丢，等 renderer ready 再投递。
    queueOpenAttachmentPaths(files, liveTarget?.webContents.id);
    if (liveTarget) focusDeepLinkTargetWindow(liveTarget);
    logger.info("[open-file] 窗口未就绪，附件先缓存", { count: files.length });
    return;
  }
  liveTarget.webContents.send(PlatformChannels.OpenAttachmentPaths, files);
  focusDeepLinkTargetWindow(liveTarget);
  logger.info("[open-file] 附件已投递到窗口", {
    windowId: liveTarget.webContents.id,
    count: files.length,
  });
}

export function handleDeepLink(
  url: string,
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void },
  options: DeepLinkWorkspaceGateOptions = {},
): boolean {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    logger.warn("[deep-link] 无法解析 URL:", url);
    return false;
  }

  if (isWorkspaceOpenUrl(parsedUrl)) {
    const workspacePath = extractWorkspaceOpenPath(parsedUrl);
    if (!workspacePath) {
      logger.warn("[deep-link] 工作区打开请求缺少 path，已忽略", {
        host: parsedUrl.hostname,
        path: parsedUrl.pathname,
      });
      return false;
    }

    if (isNetworkWorkspacePath(workspacePath)) {
      // Windows UNC 路径在 statSync 校验阶段就会触发 SMB 认证。
      // deep link 是外部输入，必须在任何文件系统探测前拒绝网络路径。
      logger.warn("[deep-link] 网络工作区路径已拒绝", { path: workspacePath });
      return false;
    }

    if (options.canOpenWorkspace && !options.canOpenWorkspace(workspacePath)) {
      // 强制升级是进程级 gate，workspace deep link 不能先进入缓存/投递路径。
      logger.warn("[deep-link] 工作区打开请求被当前启动 gate 阻止", { path: workspacePath });
      options.onWorkspaceOpenBlocked?.(workspacePath);
      return true;
    }

    const targetWindow = options.resolveApplicationWindow
      ? options.resolveApplicationWindow()
      : (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null);
    // zcode://workspace/open 来自浏览器/IM 等外部应用，不能等同于用户在
    // ZCode 内部选择目录；确认必须发生在 statSync 之前，避免项目配置被静默信任。
    if (
      !confirmExternalWorkspaceOpen(workspacePath, logger, targetWindow, options.confirmationCopy)
    ) {
      return true;
    }

    return handleOpenWorkspacePath(workspacePath, logger, {
      allowWithoutReadyWindow: true,
      resolveApplicationWindow: options.resolveApplicationWindow,
    });
  }

  return false;
}

export function registerDeepLinkProtocol(
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  },
) {
  const scheme = "zcode";

  // 外部 URL 必须位于 -- 后；否则 Windows 引号拆分可把 URL 内容变成 Electron 启动参数。
  // Inspector 早于应用 JS 和单实例锁启动，不能依赖后续 handleDeepLink 校验拦截。
  if (process.defaultApp && process.argv.length >= 2) {
    const entry = resolve(process.argv[1]!);
    const args = process.platform === "win32" ? [entry, "--"] : [entry];
    const ok = app.setAsDefaultProtocolClient(scheme, process.execPath, args);
    if (!ok) {
      logger.warn("[deep-link] 注册协议失败（defaultApp）", {
        scheme,
        execPath: process.execPath,
        entry: process.argv[1],
      });
    } else {
      logger.info("[deep-link] 注册协议成功（defaultApp）", {
        scheme,
        execPath: process.execPath,
        entry: process.argv[1],
      });
    }
    return;
  }

  const ok = app.setAsDefaultProtocolClient(scheme, process.execPath, ["--"]);
  if (!ok) {
    logger.warn("[deep-link] 注册协议失败", { scheme });
  } else {
    logger.info("[deep-link] 注册协议成功", { scheme });
  }
}

export function deliverPendingDeepLink(webContents: WebContents): void {
  rendererReadyWebContentsIds.add(webContents.id);

  if (
    pendingOpenWorkspaceRequest &&
    (pendingOpenWorkspaceRequest.targetWebContentsId == null ||
      pendingOpenWorkspaceRequest.targetWebContentsId === webContents.id)
  ) {
    webContents.send(PlatformChannels.OpenWorkspacePath, pendingOpenWorkspaceRequest.path);
    pendingOpenWorkspaceRequest = null;
  }
  for (let index = 0; index < pendingOpenAttachmentRequests.length; ) {
    const request = pendingOpenAttachmentRequests[index]!;
    if (request.targetWebContentsId == null || request.targetWebContentsId === webContents.id) {
      webContents.send(PlatformChannels.OpenAttachmentPaths, request.paths);
      pendingOpenAttachmentRequests.splice(index, 1);
    } else {
      index += 1;
    }
  }
}

export function clearDeepLinkRoutesForWindow(windowId: number): void {
  rendererReadyWebContentsIds.delete(windowId);
  if (pendingOpenWorkspaceRequest?.targetWebContentsId === windowId) {
    pendingOpenWorkspaceRequest = null;
  }
  for (const request of pendingOpenAttachmentRequests) {
    // 目标窗口关了，改由下一个 ready 的窗口接收，不丢用户打开的文件。
    if (request.targetWebContentsId === windowId) delete request.targetWebContentsId;
  }
}
