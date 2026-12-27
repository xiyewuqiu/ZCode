export const sessionAutomationStorageModule = {
  id: "session-automation-storage",
  requires: ["shared"],
  provides: ["session-automation-storage"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
