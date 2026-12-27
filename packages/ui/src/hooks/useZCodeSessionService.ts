import type { IZCodeSessionService } from "@zcode/services";
import { useServices } from "@/hooks/useServices.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

export function useZCodeSessionService(
  workspacePath?: string,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string | null,
): IZCodeSessionService {
  // 路由切换时 workspacePath 可从空变为有值；只切换服务，不切换 Hook。
  const context = useServices();
  const scoped = useWorkspaceServices(workspacePath, preferredRemoteSessionId, workspaceIdentity);
  return (workspacePath ? scoped : context).zcodeSessionService;
}
