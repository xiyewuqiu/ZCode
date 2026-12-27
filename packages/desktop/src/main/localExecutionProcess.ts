import { createHash, randomUUID } from "node:crypto";
import { MessageChannelMain, utilityProcess, type UtilityProcess } from "electron";
import { formatZCodeHostProcessName } from "@zcode/shared";
import type { ResidentExecutionControl } from "@zcode/shared/session-resident";
import { executionRootArg, localExecutionInit, type LocalExecutionInit } from "#src/local-execution/contract.js";
import { hostModulePath } from "./desktopRuntimeEnv.js";
import type { SessionResidentHub } from "./sessionResidentHub.js";

interface ExecutionLaunch {
  hub: SessionResidentHub;
  init: LocalExecutionInit;
  env: Record<string, string>;
  unavailable: (child: UtilityProcess) => boolean;
  bindProcess: (child: UtilityProcess, label: string) => void;
  dispose: (child: UtilityProcess, label: string) => void;
}

/** 没有独立的进程缓存。Hub 从 fork 到实际 exit 持有唯一可发现的物理地址。 */
export function ensureLocalExecutionProcess(launch: ExecutionLaunch) {
  const { hub, env } = launch;
  const init = localExecutionInit(launch.init);
  const environment = createHash("sha256").update(JSON.stringify([
    env.ZCODE_DATA_BASE_DIR, env.ZCODE_HOME, init.deviceMid,
    init.agentSpawnFallbackCwd, init.zcodeBuiltinProviderConfigFilePath,
  ])).digest("hex");
  const existing = hub.findLocalExecutionRoot(environment);
  if (existing) {
    // 只有本入口向生产 Hub 登记 execution-root，测试替身不要求实现 Electron 全接口。
    const root = existing as UtilityProcess;
    if (launch.unavailable(root)) throw new Error("Local execution root is closing");
    return { environment, root };
  }

  const hostId = randomUUID();
  const label = `execution-${hostId}`;
  const root = utilityProcess.fork(hostModulePath, [executionRootArg], {
    serviceName: formatZCodeHostProcessName(label),
    execArgv: ["--no-warnings"],
    env: { ...env, ZCODE_PROCESS_LABEL: label },
  });
  try {
    hub.registerLocalExecutionRoot({ hostId, child: root, environment });
    launch.bindProcess(root, label);
    if (launch.unavailable(root) || hub.findLocalExecutionRoot(environment) !== root) {
      throw new Error("Local execution root stopped during initialization");
    }
    root.postMessage(init);
    return { environment, root };
  } catch (error) {
    launch.dispose(root, label);
    throw error;
  }
}

/** 首窗也只有一条私有端口，不因根未就绪或退出而选举窗口执行者。 */
export function connectLocalExecutionProcess(
  hub: SessionResidentHub, execution: ReturnType<typeof ensureLocalExecutionProcess>,
  hostId: string, child: UtilityProcess,
): void {
  const { environment, root } = execution;
  const binding = hub.bindLocalExecution(hostId, child, environment, root);
  if (binding?.root !== root) throw new Error("Local execution binding unavailable");
  const { routeId } = binding;
  const { port1, port2 } = new MessageChannelMain();
  try {
    root.postMessage({ type: "execution/serve", routeId } satisfies ResidentExecutionControl, [port1]);
    child.postMessage({ type: "execution/connect", routeId } satisfies ResidentExecutionControl, [port2]);
  } catch (error) {
    port1.close();
    port2.close();
    throw error;
  }
}
