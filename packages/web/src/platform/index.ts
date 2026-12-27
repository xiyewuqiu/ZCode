import type { IPlatformService } from "#src/platform/contract.js";
import { playTaskNotificationSound } from "@zcode/ui";
import { saveBrowserFile } from "#src/platform/saveBrowserFile.js";

export {
  bindWebAttachment,
  hasExactServerRemoteInfoValues,
  prepareWebAttachment,
  WebTargetChangedError,
  webTarget,
} from "#src/platform/webAttachment.js";

function showBrowserTaskNotification(payload: Parameters<IPlatformService["showTaskNotification"]>[0]): void {
  if (
    document.hasFocus() ||
    typeof window.Notification === "undefined" ||
    window.Notification.permission !== "granted"
  ) {
    return;
  }
  try {
    new window.Notification(payload.title, { body: payload.body, silent: true });
    void playTaskNotificationSound();
  } catch {
    // 部分浏览器即使已授权也不支持页面直接创建通知；不影响任务本身。
  }
}

function browserDeviceId(): string {
  const platform = globalThis.navigator?.platform ?? "";
  const screenWidth = globalThis.screen?.width;
  const screenHeight = globalThis.screen?.height;
  const colorDepth = globalThis.screen?.colorDepth;
  const parts = [
    platform,
    screenWidth !== undefined ? String(screenWidth) : "",
    screenHeight !== undefined ? String(screenHeight) : "",
    colorDepth !== undefined ? String(colorDepth) : "",
  ];
  return parts.filter(Boolean).join("|");
}

/** 浏览器能力在调用时读取；平台入口不持有页面挂接或工作区服务。 */
export function createWebPlatform(): IPlatformService {
  return {
    canSelectFilePath: false,
    canOpenLocalFiles: false,
    saveFile: saveBrowserFile,
    selectDirectory: () => Promise.resolve(null),
    selectFile: () => Promise.resolve(null),
    selectFiles: () => Promise.resolve([]),
    getPathForFile: () => null,
    createTempTextAttachment: () =>
      Promise.reject(new Error("Temporary text attachments require a desktop host")),
    onRemoteConnectionLog: () => () => {},
    onRemoteSessionClosed: () => () => {},
    activateOrSetWorkspace: () => Promise.resolve({ activated: false }),
    async connectRemote(options) {
      return {
        success: false,
        error: `Remote connect is not supported in Web mode: ${options.kind}`,
      };
    },
    cancelPendingRemoteConnection: () => Promise.resolve(),
    disposeRemoteSession: () => Promise.resolve(),
    isDockerAvailable: () => Promise.resolve(false),
    listWSLDistros: () => Promise.resolve([]),
    listDockerContainers: () => Promise.resolve([]),
    listSSHConfigAliases: () => Promise.resolve([]),
    loadMcpFromUserDirectory: () => Promise.resolve({ servers: [] }),
    saveMcpToUserDirectory: () =>
      Promise.resolve({
        success: false,
        error: "MCP native directory management is unavailable in standalone web mode",
      }),
    openExternal: (url) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    openInFileManager: () =>
      Promise.resolve({ success: false, error: "Not supported in web mode" }),
    openExternalFile: () => Promise.resolve({ success: false, error: "Not supported in web mode" }),
    notifyRendererReady: () => {},
    showTaskNotification: (payload) => showBrowserTaskNotification(payload),
    syncWindowTabs: () => {},
    syncWindowUnreadCount: () => {},
    syncActiveTaskSession: () => {},
    onFocusTab: () => () => {},
    onNewTab: () => () => {},
    onCloseActiveContextRequest: () => () => {},
    onOpenBrowserUrl: () => () => {},
    onNewTask: () => () => {},
    onOpenWorkspace: () => () => {},
    onWindowFullscreenChanged: () => () => {},
    onTaskNotificationClick: () => () => {},
    exportLogs: () => Promise.resolve({ success: false, error: "Not supported in web mode" }),
    importChromeBrowserData: () =>
      Promise.resolve({
        success: false,
        cookies: { imported: 0, skipped: 0, failed: 0 },
        localStorage: {
          originsImported: 0,
          entriesImported: 0,
          originsSkipped: 0,
          originsFailed: 0,
        },
        error: "chrome_import_not_supported" as const,
      }),
    clearEmbeddedBrowserData: () =>
      Promise.resolve({ success: false, error: "Not supported in web mode" }),
    getDesktopSessionActivity: () => Promise.resolve({ runningAgentSessionCount: 0 }),
    getDesktopZoomLevel: () => Promise.resolve({ zoomLevel: 0 }),
    onDesktopZoomLevelChanged: () => () => {},
    getInstalledEditors: () => Promise.resolve([]),
    getFileApplications: () => Promise.resolve([]),
    openFileWithApplication: () => Promise.resolve({ success: false, error: "not_supported" }),
    openInEditor: () => Promise.resolve({ success: false, error: "Not supported in web mode" }),
    executeDesktopCommand: () => Promise.resolve(),
    setApplicationLocale: () => Promise.resolve(),
    setTitleBarTheme: () => Promise.resolve(),
    getDeviceId: () => browserDeviceId(),
  };
}
