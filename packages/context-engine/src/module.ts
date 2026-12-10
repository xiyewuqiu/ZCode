/**
 * @zcode/context-engine 模块清单（architecture-governance managed 模块）。
 */
export const contextEngineModule = {
  id: "context-engine",
  requires: ["shared"],
  provides: ["context-engine"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
