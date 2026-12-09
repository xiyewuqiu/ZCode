import type { BotRemoteWorkspaceResolver } from "./contract.js";

export function resolveExample(
  resolver: BotRemoteWorkspaceResolver,
  workspace: Parameters<BotRemoteWorkspaceResolver>[0],
  purpose: Parameters<BotRemoteWorkspaceResolver>[1],
) {
  return resolver(workspace, purpose);
}
