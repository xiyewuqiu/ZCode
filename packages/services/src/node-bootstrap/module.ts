/**
 * node-bootstrap 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const nodeBootstrapModule = {
  id: "node-bootstrap",
  requires: [
    "app-control",
    "context-composition",
    "context-engine",
    "credential-security",
    "mcp-apps-protocol",
    "plugin-host-queries",
    "remote-input-prediction",
    "remote-resident-rows-range",
    "rpc",
    "services",
    "session",
    "session-control",
    "shared",
  ],
  provides: ["node-bootstrap"],
  publicEntrypoints: [
    "index.ts",
    "contract.ts",
    "../localRuntimeComposition.ts",
    "../prompt-enhancer/promptEnhancerChannel.ts",
    "../zcode-agent/sessionChildBinding.ts",
    "../zcode-agent/sessionCreationAdmission.ts",
    "../zcode-agent/sessionWriteAdmission.ts",
    "../zcode-agent/sourceSessionWrites.ts",
  ],
} as const;
