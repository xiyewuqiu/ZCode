export const serverCoreSupervisionModule = {
  id: "server-core-supervision",
  requires: ["services", "shared", "zcode-server-cli"],
  provides: ["server-core-supervision"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
