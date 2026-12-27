import { resolveSessionResidentAccessView } from "./contract.js";

export function exampleSessionResidentReadonlyView() {
  return resolveSessionResidentAccessView({
    role: "readonly",
    isDesktop: true,
    workspacePath: "C:/workspace",
    sessionId: "session-1",
    readonlyLeaseActive: true,
    projection: {
      sessionId: "session-1",
      status: "live",
      projectionReady: true,
      lifecycleState: "running",
      backgroundWorks: [],
    },
  });
}
