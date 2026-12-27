import { createMessagePortServiceConnection } from "@zcode/client";
import { InternalChannels } from "@zcode/shared";
import { getSourceSettingsServices, registerSourceSettingsServices } from "@zcode/ui";

// 当前登记只认本窗口的 store。弱引用只记录交接身份，不持有连接或另建 Source 注册表。
const consumedPorts = new WeakSet<MessagePort>();
const attachmentIds = new WeakMap<object, string>();

export function handleSourceSettingsServicePortMessage(event: MessageEvent): boolean {
  if (
    !event.isTrusted || event.source !== window ||
    event.data?.type !== InternalChannels.SourceSettingsServicePort
  ) {
    return false;
  }
  const { sourceServerId, attachmentId } = event.data;
  const [port] = event.ports;
  if (
    !port || event.ports.length !== 1 ||
    typeof sourceServerId !== "string" || !sourceServerId.trim() ||
    typeof attachmentId !== "string" || !attachmentId.trim()
  ) {
    for (const unexpected of event.ports) {
      if (!consumedPorts.has(unexpected)) unexpected.close();
    }
    return true;
  }
  // SDK 对同一端口返回同一个 connection。重复注册会触发 store.dispose(previous)，
  // 恰好关闭新登记所用的连接；同 attachment 的另一只端口也不能替代现任。
  if (consumedPorts.has(port)) return true;
  consumedPorts.add(port);
  const current = getSourceSettingsServices(sourceServerId);
  if (current && attachmentIds.get(current) === attachmentId) {
    port.close();
    return true;
  }

  // Host 总是注册 managed-worktree-inventory；设备不支持时由 Host 返回能力错误。
  const connection = createMessagePortServiceConnection(port, {
    managedWorktreeInventoryService: true,
  });
  const closed = () => connection.state === "closing" || connection.state === "closed";
  if (closed()) return true;
  attachmentIds.set(connection.services, attachmentId);
  try {
    const release = registerSourceSettingsServices({
      sourceServerId,
      attachmentId,
      services: connection.services,
      dispose: connection.dispose,
    });
    // 注册会同步通知订阅者，期间可重入换代；SDK 的 onDidClose 不回放，且
    // messageerror / 解码失败后不保证另有原生 close。release 已绑定具体 store entry。
    if (closed()) release();
    else {
      window.addEventListener("pagehide", release, { once: true });
      connection.onDidClose(() => {
        window.removeEventListener("pagehide", release);
        release();
      });
    }
  } catch (error) {
    connection.dispose();
    throw error;
  }
  return true;
}
