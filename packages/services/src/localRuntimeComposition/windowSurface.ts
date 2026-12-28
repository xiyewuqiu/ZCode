import { zcodeStorageStartupStateSchema } from "@zcode/shared";
import { IZCodeAgentService, type ServiceCollection } from "../index.js";

/** 在调用窗口装饰器前核对管理面，不能把具备执行能力的私有 Agent 当作断链 fallback。 */
export function assertWindowManagementSurface(management: IZCodeAgentService): void {
  if (!management || typeof management.disposeAll !== "function" || [
    management.initialize, management.getStorageStartupState, management.createSession,
    management.resumeSession, management.sendConversationCommandV4, management.subscribeConversationV4,
  ].some((method) => method !== undefined)) {
    throw new Error("Window management must not expose local execution");
  }
}

/** 复用 Window Host 的 internal 连接。只有原 Host 负责 $open / $close 和端口撤销。 */
export async function connectLocalCentralService(
  services: ServiceCollection,
  connection: IZCodeAgentService,
  startupDirectory: string | undefined,
): Promise<() => void> {
  const assertCurrent = () => {
    if (services.lifecycle !== "open" || services.get(IZCodeAgentService) !== connection) {
      throw new Error("fault.connection.closed");
    }
  };
  const snapshot = await services.runWhileOpen(() => {
    assertCurrent();
    if (typeof connection.getStorageStartupState !== "function" ||
        typeof connection.sendConversationCommandV4 !== "function" ||
        typeof connection.subscribeConversationV4 !== "function") {
      throw new Error("Window surface requires a resident execution connection");
    }
    // 修复原因（2026-12-27）：Initialize 只表示私有频道已发布，$open 仍可能失败。
    // 在同一连接号后排一次纯观察，不能用 initialize / prepareStorage 冷启 Worker 试连。
    return connection.getStorageStartupState({ workspacePath: startupDirectory || process.cwd() });
  });
  // 修复原因（2026-12-28）：断链由原 RPC 拒绝；成功回包也可能跨过集合排空，交出激活动作前再验原连接。
  assertCurrent();
  if (snapshot !== null && (typeof snapshot !== "object" || Array.isArray(snapshot) ||
      !Number.isSafeInteger(snapshot.generation) || snapshot.generation < 1 ||
      (snapshot.state !== null && !zcodeStorageStartupStateSchema.safeParse(snapshot.state).success))) {
    throw new Error("Invalid local execution connection response");
  }
  return assertCurrent;
}
