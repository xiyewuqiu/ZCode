export const cliSessionSchemaModule = {
  id: "cli-session-schema",
  owner: "persistence",
  requires: ["sqlite-storage", "shared", "zcode-cli"],
  provides: ["cli-session-schema"],
  publicEntrypoints: ["index.ts", "contract.ts"],
  layers: { adapters: "." },
} as const;
