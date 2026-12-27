/**
 * session-resident UI 模块清单（architecture-governance managed 模块）。
 * 层：ui。会话归属和 lease 由 Host/Main 所有，本模块只提供产品投影。
 */
export const sessionResidentModule = {
  id: "session-resident",
  requires: ["shared", "remote-connection-flow", "ui"],
  provides: ["session-resident"],
  publicEntrypoints: ["index.ts", "contract.ts", "SessionResidentAccessNotice.tsx"],
} as const;
