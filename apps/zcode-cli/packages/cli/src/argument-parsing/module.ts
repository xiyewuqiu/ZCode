/**
 * cli-arguments 模块清单（architecture-governance managed 模块）。
 * 层：adapters。参数解析与 terminal attachment 共用 CLI 适配边界；修改 requires 时同步更新
 * architecture-policy.yaml（检查器会校验两者一致）。
 */
export const cliArgumentsModule = {
  id: "cli-arguments",
  requires: ["shared", "zcode-cli"],
  provides: ["cli-arguments"],
  publicEntrypoints: ["../arguments.ts", "contract.ts", "../terminal-attachment/client.ts"],
} as const;
