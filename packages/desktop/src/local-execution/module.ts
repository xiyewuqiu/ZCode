export const desktopLocalExecutionModule = {
  id: "desktop-local-execution",
  layer: "adapters",
  requires: ["desktop", "rpc", "services", "shared"],
  provides: ["desktop-local-execution"],
  publicEntrypoints: [
    "contract.ts",
    "../main/localExecutionProcess.ts",
    "../main/taskRealtimeBus.ts",
    "../host/localExecutionSurface.ts",
    "../host/sessionResidentAgentService.ts",
    "../host/sessionResidentBridge.ts",
  ],
} as const;
