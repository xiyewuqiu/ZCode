export const sqliteStorageModule = {
  id: "sqlite-storage",
  owner: "persistence",
  requires: [],
  provides: ["sqlite-storage"],
  publicEntrypoints: ["index.ts", "contract.ts"],
  layers: { adapters: "." },
} as const;
