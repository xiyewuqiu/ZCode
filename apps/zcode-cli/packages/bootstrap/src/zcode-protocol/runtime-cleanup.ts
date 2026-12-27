import type { Logger, McpPort } from "@zcode/contracts";
import type { McpConnectionPool, McpTelemetryTracker } from "@zcode/adapters/mcp";
import type { SqliteSessionStore } from "@zcode/adapters/storage";
import { disposeContextEngines } from "@zcode/core";
import { shutdownPreparedModelTelemetry } from "@zcode/telemetry";
import { closeSessionStore } from "../app/session-store.js";
import type { NodeReplBrowserBroker } from "../app/node-repl-browser-broker.js";
import type { ZCodeProcessResourceSampler } from "../process-resource-sampler.js";
import type { ZCodeProtocolAgentServer } from "./server.js";

const DEFAULT_CLEANUP_BUDGET_MS = 1_200;
const CLEANUP_STEP_BUDGET_MS = 400;

/**
 * 按绝对毫秒截止时间限制各步骤的等待，不以超时替代释放成功。
 * 只有会话关闭和投影释放都真正成功才关存储；任一等待超时时，迟到的清理仍可继续。
 */
export async function cleanupProtocolRuntime(options: {
  logger: Logger;
  deadlineAt?: number;
  server?: Pick<ZCodeProtocolAgentServer, "shutdown" | "disposeProjections">;
  processResourceSampler?: Pick<ZCodeProcessResourceSampler, "stop">;
  mcpTelemetryTracker?: Pick<McpTelemetryTracker, "stop">;
  nodeReplBrowserBroker?: Pick<NodeReplBrowserBroker, "close">;
  mcpPort?: Pick<McpPort, "close">;
  mcpConnectionPool?: Pick<McpConnectionPool, "close">;
  sessionStore?: SqliteSessionStore;
  providerRegistryRuntime?: { dispose(): unknown };
  pluginPreparation?: { dispose(): unknown };
}): Promise<void> {
  const deadline = options.deadlineAt ?? Date.now() + DEFAULT_CLEANUP_BUDGET_MS;
  const warn = (resource: string, error: unknown) => {
    options.logger.warn(`ZCode Protocol ${resource} shutdown failed`, {
      errorType: error instanceof Error ? error.name : typeof error,
      event: `zcode_protocol.${resource}.shutdown.failed`,
      module: "bootstrap.zcode_protocol",
    });
  };
  // 真实结果和有界等待分开。计时器先到时仍需观察原任务的失败，不能把超时当成释放回执。
  const attempt = (resource: string, cleanup: () => unknown) =>
    Promise.resolve().then(cleanup).then(
      () => true,
      (error: unknown) => {
        warn(resource, error);
        return false;
      },
    );
  const wait = async (resource: string, result: Promise<boolean>) => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        result,
        new Promise<undefined>((resolve) => {
          timeout = setTimeout(() => {
            warn(resource, new Error("Protocol cleanup timed out"));
            resolve(undefined);
          }, Math.max(0, Math.min(CLEANUP_STEP_BUDGET_MS, deadline - Date.now())));
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
  const step = (resource: string, cleanup: () => unknown) => wait(resource, attempt(resource, cleanup));
  await Promise.all([
    step("sampler", () => options.processResourceSampler?.stop()),
    step("plugin_preparation", () => options.pluginPreparation?.dispose()),
    step("mcp_telemetry", () => options.mcpTelemetryTracker?.stop()),
  ]);
  const sessions = attempt("sessions", () => options.server?.shutdown());
  const sessionResult = await wait("sessions", sessions);
  const projections = attempt("projections", () => options.server?.disposeProjections());
  const projectionResult = await wait("projections", projections);
  await Promise.all([
    step("node_repl_browser_broker", () => options.nodeReplBrowserBroker?.close()),
    // 不能在同一个 finally 内 await：port 挂起时 pool 仍必须得到 close。
    step("mcp", () => options.mcpPort?.close()),
    step("mcp_pool", () => options.mcpConnectionPool?.close()),
  ]);
  // 关闭存储会撤销运行预留。收尾失败时保留预留，待进程退出后按存活事实回收。
  const closeStore = async () => {
    const store = options.sessionStore;
    if (!store) return;
    const [stopped, disposed] = await Promise.all([sessions, projections]);
    if (stopped && disposed) await attempt("session_store", () => closeSessionStore(store));
  };
  const closing = closeStore();
  await Promise.all([
    sessionResult === undefined || projectionResult === undefined ? undefined : closing,
    step("provider_registry", () => options.providerRegistryRuntime?.dispose()),
    step("telemetry", () => shutdownPreparedModelTelemetry()),
  ]);
  // 进程级 workspace ContextEngine 注册表：只在 protocol 全局 shutdown 释放一次，
  // 不随单个 session 的 shutdownSessionRuntime 回收（同 workspace 的其它会话仍在用）。
  await step("context_engines", () => disposeContextEngines());
}
