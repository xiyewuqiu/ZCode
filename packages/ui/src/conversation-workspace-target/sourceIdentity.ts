import { parseRemoteWorkspaceIdentity } from "@zcode/shared";
import type { WorkspaceTabState } from "@/store/tabStore.js";

export function getWorkspaceSourceServerId(tab: Pick<WorkspaceTabState, "workspaceIdentity" | "workspacePath" | "remoteTarget">): string | null {
  if (tab.remoteTarget?.kind === "server") return null;
  // 与 Registry 键一致；不能因旧 tab 的首尾空白丢失 Source 后改按线路恢复。
  const identity = tab.workspaceIdentity?.trim();
  const parsed = identity ? parseRemoteWorkspaceIdentity(identity) : null;
  return parsed?.kind === "server" ? parsed.sourceServerId ?? null : null;
}
