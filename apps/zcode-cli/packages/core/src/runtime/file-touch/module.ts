/**
 * cli-file-touch 模块清单（architecture-governance managed 模块）。
 * 层：contract / app。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const cliFileTouchModule = {
  id: "cli-file-touch",
  requires: ["shared", "zcode-cli"],
  provides: ["cli-file-touch"],
  publicEntrypoints: ["contract.ts", "runtime.ts"],
} as const;
