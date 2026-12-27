// composer parity：Esc → stop 的忽略判定（纯函数，无宿主依赖）。
export function shouldIgnoreEscapeForStopGeneration(
  event: KeyboardEvent,
  canWriteSession = true,
): boolean {
  // Esc 只允许当前 attachment 的写 owner 处理。把这道门放进快捷键判定，避免
  // window listener 的迟到事件绕过 SessionPane 的只读展示状态。
  if (!canWriteSession) return true;
  // 首次 Esc 取消增强后，增强监听已卸载。长按产生的重复事件不能再停会话，输入法选词也不触发停止。
  if (event.defaultPrevented || event.repeat || event.isComposing) {
    return true;
  }

  const path = event.composedPath();
  return path.some((target) => {
    if (!target || typeof target !== "object") {
      return false;
    }

    const maybeElement = target as {
      dataset?: { slot?: string };
      getAttribute?: (name: string) => string | null;
    };
    return (
      // Cmd/Ctrl+P 文件选择弹窗用 Escape 关闭时，同一事件会继续
      // 冒泡到窗口；识别 Radix/Dialog 事件路径并跳过停止任务，避免「关闭弹窗」误停生成。
      maybeElement.dataset?.slot === "dialog-content" ||
      maybeElement.getAttribute?.("role") === "dialog"
    );
  });
}
