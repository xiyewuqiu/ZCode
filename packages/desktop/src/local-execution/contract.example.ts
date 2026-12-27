import { localExecutionInit } from "./contract.js";

/** 首窗启动输入投影后仅包含进程级参数，工作区由稍后的连接请求提供。 */
const firstWindow = {
  type: "init-local" as const,
  workspacePath: "/example/project",
  zcodeBuiltinProviderConfigFilePath: "/example/builtin.json",
};
export const rootInit = localExecutionInit(firstWindow);
