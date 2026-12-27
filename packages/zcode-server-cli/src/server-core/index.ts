// Server Core 的 Host-facing 协议入口。
// Core 进程入口、HTTP 装配和 ingress token 仍由 server-core 自己持有；Supervisor
// 只通过这里消费条件停机的消息 schema 与 gate，避免跨目录深导入实现文件。
export {
  CoreUpdateGate,
  updateIdleResult,
  updateShutdownAck,
} from "./updateIdle.js";
export type { CoreHttpServer } from "./http.js";
export {
  ProxyStdioError,
  runProxyStdio,
  type ProxyStdioOptions,
} from "./proxyStdio.js";
