/**
 * cli-arguments 模块清单（architecture-governance managed 模块）。
 * 层：adapters。包含全局参数、命令分组、类型、计划、终端挂接和 SEA 启动准备。修改 requires 时同步更新
 * architecture-policy.yaml（检查器会校验两者一致）。
 */
export const cliArgumentsModule = {
  id: "cli-arguments",
  requires: ["shared", "zcode-cli"],
  provides: ["cli-arguments"],
  publicEntrypoints: [
    "../arguments.ts",
    "../cli-types.ts",
    "contract.ts",
    "../commands/index.ts",
    "../terminal-attachment/client.ts",
    "../terminal-attachment/controller.ts",
    "../workflow-plan/index.ts",
    "../sea-keyring-runtime.ts",
  ],
} as const;
