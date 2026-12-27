import { BrowserWindow, ipcMain } from "electron";
import {
  desktopPrepareProjectWorkspaceIpcRequestSchema,
  formatZodError,
  PlatformChannels,
  type HostPreparedProjectWorkspace,
  type ProjectWorkspaceNavigationRequest,
} from "@zcode/shared";

/**
 * Desktop project navigation IPC 的 Main-side contract。
 *
 * `prepareProjectWorkspace` 的窗口参数必须来自 IPC sender；调用方不能提交 windowId、Host
 * 路由键或 clientMode。具体的 trusted clientMode 选择由绑定方固定为 desktop-continuous。
 */
export interface DesktopProjectWorkspaceNavigationIpcContract {
  prepareProjectWorkspace(
    win: BrowserWindow,
    request: ProjectWorkspaceNavigationRequest,
    requestId?: string,
  ): Promise<HostPreparedProjectWorkspace>;
}

// Main 入口只注册一次；测试/热重载重复装配时不叠加同名 handler。
const registeredIpcMains = new WeakSet<object>();

export function registerDesktopProjectWorkspaceNavigationIpc(
  contract: DesktopProjectWorkspaceNavigationIpcContract,
): void {
  if (registeredIpcMains.has(ipcMain)) return;
  registeredIpcMains.add(ipcMain);

  ipcMain.handle(PlatformChannels.PrepareProjectWorkspace, async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Project workspace preparation requires a desktop window");
    }

    const parsed = desktopPrepareProjectWorkspaceIpcRequestSchema.safeParse(payload);
    if (!parsed.success) {
      throw new TypeError(
        `Invalid project workspace navigation request: ${formatZodError(parsed.error)}`,
      );
    }

    // 业务 admission 的 reject 不在这里转换成 unsupported；R53 需要区分能力缺失与真实拒绝。
    return contract.prepareProjectWorkspace(win, parsed.data.request, parsed.data.requestId);
  });
}
