// Supervisor 对外的进程内入口。生命周期状态只能由 Supervisor 持有；更新辅助函数
// 通过 server-core/index.ts 消费 Core 的条件停机协议，不从调用方暴露内部文件路径。
export { CrashBudget } from "./crashBudget.js";
export { Supervisor } from "./supervisor.js";
export type { CoreLauncher, SupervisorOptions } from "./supervisor.js";
