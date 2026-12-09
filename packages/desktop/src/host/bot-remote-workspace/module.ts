export const botRemoteWorkspaceModule = {
  id: "bot-remote-workspace",
  requires: ["shared", "services", "desktop"],
  provides: ["bot-remote-workspace"],
  publicEntrypoints: ["contract.ts", "../botRemoteWorkspaceResolver.ts"],
  owner: "conversation",
} as const;
