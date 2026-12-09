import { parseRemoteWorkspaceIdentity } from "@zcode/shared";
import type { WorkspaceTabState } from "@/store/tabStore.js";

export function getWorkspaceSourceServerId(tab: Pick<WorkspaceTabState, "workspaceIdentity" | "workspacePath" | "remoteTarget">): string | null {
  if (tab.remoteTarget?.kind === "server") return null;
  const parsed = tab.workspaceIdentity ? parseRemoteWorkspaceIdentity(tab.workspaceIdentity) : null;
  return parsed?.kind === "server" ? parsed.sourceServerId ?? null : null;
}
