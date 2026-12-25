/**
 * project 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const projectModule = {
  id: "project",
  // rpc：旧远端没有 inspectProjectRoots 时按 ProxyChannel 的固定消息判定「不支持」；
  // context-engine：只读仓库画像复用 scanWorkspace 的黑名单/ignore 约定，不另写扫描规则。
  requires: ["project-storage", "services", "shared", "rpc", "context-engine"],
  provides: ["project"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
