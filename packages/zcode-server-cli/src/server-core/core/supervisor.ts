import { createServiceLogger } from "@zcode/services/node";
import { ZCODE_VERSION, type SourceServerRunningTask } from "@zcode/shared";
import { CORE_HEARTBEAT_INTERVAL_MS, coreCommandSchema } from "../../contracts.js";
import { installParentDisconnectHandler } from "../parentDisconnect.js";
import type { CoreSupervisionPort } from "./contract.js";

// 修复原因（2026-12-27）：导出声明须经公开工厂引用日志类型，不能依赖 services 内部的 ServiceLogger 路径。
export const log: ReturnType<typeof createServiceLogger> = createServiceLogger("server-core");

export function send(message: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) {
      reject(new Error("Supervisor IPC disconnected"));
      return;
    }
    process.send(message, (error: Error | null) => error ? reject(error) : resolve());
  });
}

export function reportIpcError(error: unknown): void {
  // 修复原因（2026-12-27）：IPC 生命周期回报没有 traceId，首参传文案会被误记为 trace。
  if (process.connected) log.warn(undefined, "failed to report Core lifecycle event", error);
}

// 启动时就要接收停止请求；门在 HTTP 监听后才可用，不能在绑定时捕获它的初值。
export function bindSupervisor(
  generation: number,
  core: CoreSupervisionPort,
): () => void {
  const onTerm = () => core.requestShutdown("SIGTERM");
  const onInterrupt = () => core.requestShutdown("SIGINT");
  const onMessage = (message: unknown) => {
    if (core.isStopping()) return;
    if (coreCommandSchema.safeParse(message).success) {
      core.requestShutdown("requested");
      return;
    }
    void core.getUpdateGate()?.handle(message, generation, send, (id) => core.requestShutdown("idle", id)).catch(reportIpcError);
  };
  const disposeParentDisconnectHandler = installParentDisconnectHandler(() => core.requestShutdown("parent-disconnected"));
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInterrupt);
  process.on("message", onMessage);
  return () => {
    disposeParentDisconnectHandler();
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInterrupt);
    process.off("message", onMessage);
  };
}

export function sendReady(generation: number, http: { host: string; port: number }): Promise<void> {
  return send({
    type: "ready",
    host: http.host,
    port: http.port,
    version: ZCODE_VERSION,
    ...(process.env.ZCODE_SERVER_RELEASE_ID?.trim()
      ? { releaseId: process.env.ZCODE_SERVER_RELEASE_ID.trim() }
      : {}),
    generation,
  });
}

export function startHeartbeat(readRunningTasks: () => readonly SourceServerRunningTask[]): NodeJS.Timeout {
  return setInterval(() => {
    const runningTasks = readRunningTasks();
    void send({ type: "heartbeat", runningTasks, at: Date.now(), runningTaskCount: runningTasks.length })
      .catch(reportIpcError);
  }, CORE_HEARTBEAT_INTERVAL_MS);
}
