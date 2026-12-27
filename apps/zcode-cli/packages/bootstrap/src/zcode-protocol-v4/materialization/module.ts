export const conversationMaterializationModule = {
  id: "cli-conversation-materialization",
  requires: ["shared", "zcode-cli"],
  provides: ["cli-conversation-materialization"],
  publicEntrypoints: [
    "index.ts",
    "contract.ts",
    "../product-projection/index.ts",
    "../topic-frame-reservation.ts",
  ],
} as const;
