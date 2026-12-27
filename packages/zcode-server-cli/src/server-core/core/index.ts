export type { CoreSupervisionPort } from "./contract.js";
export { serverCoreSupervisionModule } from "./module.js";
// 修复原因（2026-12-27）：Core 通过此入口装配监督通道，只导出类型和元数据会丢失运行时绑定。
export { bindSupervisor, log, reportIpcError, send, sendReady, startHeartbeat } from "./supervisor.js";
