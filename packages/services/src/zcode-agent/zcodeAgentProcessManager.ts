/* eslint-disable max-lines -- zcodeAgentProcessManager 集中维护 agent 子进程启动、复用、空闲探测和 runtime identity，拆分会扩大进程生命周期状态同步面 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Emitter } from "@zcode/rpc";
import {
  GEN_UI_OUTPUT_DIRECTORY,
  GEN_UI_OUTPUT_ROOT_ENV,
  ZCODE_CONTEXT_INDEX_ROOT_ENV,
  resolveSharedContextIndexRootDir,
} from "@zcode/shared/node";
import {
  parseZCodeProcessDiagnostic,
  ZCODE_AGENT_LIFECYCLE_LOG_MARKER,
  ZCODE_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS,
  ZCODE_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS,
  ZCODE_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS,
} from "@zcode/shared/process-diagnostic";
import {
  classifyAgentProcessExitCause,
  redactAgentDiagnosticSecrets,
  type AgentProcessExitCause,
} from "@zcode/shared/agent-crash-diagnostic";
import {
  ZCODE_AGENT_RUNTIME,
  ZCODE_AGENT_PROVIDER,
  ZCODE_RUNTIME_ENV_KEY,
  resolveWorkspaceKey,
  resolveZCodeRuntimeEnv,
  sanitizeZCodeRuntimeEnv,
  sameWorkspaceRoutePath,
  workspaceCheckIdleResultSchema,
  zcodeProtocolMethods,
} from "@zcode/shared";
import { createServiceLogger, getLogErrorName } from "#src/logger/serviceLogger.js";
import { getAppConfigDir, getDataBaseDir, getZCodeDataRootDir } from "#src/paths.js";
import { shouldSpawnInDetachedProcessGroup } from "#src/process/processTreeTerminator.js";
import type { RuntimeProcessLifecycleReporter } from "#src/process/runtimeProcessLifecycle.js";
import { buildAgentWorkspaceIdentityEnv } from "#src/runtime-tools/agentProxyEnv.js";
import {
  findZCodeAgentRuntimeBinary,
  findZCodeAgentRuntimeNodeBundle,
} from "#src/runtime-tools/providerRuntimeResolver.js";
import { spawnWindowsRuntimeHost } from "#src/windows-runtime-host/index.js";
import { createAgentStderrTail } from "./agentStderrCollector.js";
import { localRuntimeNetworkCapture } from "./localRuntimeNetworkCapture.js";
import type { ZCodeAgentStorageStartupSnapshot } from "./zcodeAgent.js";
import type { ZCodeAgentPresentationSurface } from "./zcodeAgentPresentationSurface.js";
import { resolveZCodeAgentSpawnCwd } from "./zcodeAgentSpawnCwd.js";
import { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import { readZCodeStdioTapDevState } from "./zcodeStdioTapDevConfig.js";
import { ZCodeStdioTransport } from "./zcodeStdioTransport.js";

export interface ZCodeAgentCommand {
  /** 本地配套 CLI bundle 的存储专用 Worker 入口；远端/自定义命令不推断能力。 */
  storagePreparationEntry?: string;
  /** 本次部署的 Agent 支持迁移前的启动通知；旧自定义命令保持原协议。 */
  supportsStorageStartup?: boolean;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface ZCodeAgentCommandResolverContext {
  presentationSurface?: ZCodeAgentPresentationSurface;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
}

export type ZCodeAgentCommandResolver = (
  context: ZCodeAgentCommandResolverContext,
) => Promise<ZCodeAgentCommand | null> | ZCodeAgentCommand | null;

type RuntimeWorkspace = { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string };

/** 复用 Worker 前同时核对已选执行目录和远端连接代；不能只凭 workspace identity/path 猜测同一执行环境。 */
function sameRuntimeWorkspace(left: RuntimeWorkspace, right: RuntimeWorkspace): boolean {
  return sameWorkspaceRoutePath(left.workspacePath, right.workspacePath) &&
    (left.remoteSessionId?.trim() || null) === (right.remoteSessionId?.trim() || null);
}

const SHARED_TASK_RUNTIME_KEY = "shared-local-tasks";
interface RuntimeBinding {
  workspace: RuntimeWorkspace;
  processKey: string;
  /** 只在真实启动后绑定，保留至旧树确认退出，供迟到诊断匹配原实例。 */
  runtimeIdentity?: ZCodeAgentRuntimeIdentity;
  unavailable?: boolean;
}

interface AllocationFlight<T> {
  controller: AbortController;
  promise: Promise<T>;
}

interface WorkspaceAllocation extends AllocationFlight<RuntimeBinding> {
  workspace: RuntimeWorkspace;
}

interface RuntimeStart extends AllocationFlight<ManagedZCodeAgentProcess> {
  /** Windows helper 可能在撤销后才交付，只能核验这次启动接管的树。 */
  managed?: ManagedZCodeAgentProcess;
}

export interface ZCodeAgentProcessManagerOptions {
  /** Host 项目事实决定首次分配；运行中的绑定不随项目移动改变。 */
  useSharedTaskRuntime?: (workspace: RuntimeWorkspace) => Promise<boolean>;

  commandResolver?: ZCodeAgentCommandResolver;
  presentationSurface?: ZCodeAgentPresentationSurface;
  requestTimeoutMs?: number;
  processLifecycleReporter?: RuntimeProcessLifecycleReporter;
  /**
   * 进程泳道标识。同一 workspace 的不同泳道各走独立 manager 实例；lane 会写入
   * runtimeIdentity 与 spawn/exit 日志，便于排障区分。
   * 缺省为 chat 主泳道，不追加任何标记。
   */
  lane?: string;
  /**
   * 仅 plugin / mcp-status 专用控制泳道使用。到期只发起空闲探测，
   * 必须由 CLI 确认已排空并复核实例与活动代次后才可回收。
   */
  idleTimeoutMs?: number;
  /**
   * 仅当默认进程 cwd 等于目标 workspace 且该目录不可用时使用。
   * 业务 workspacePath/workspaceKey 不随 cwd 兜底改变。
   */
  spawnFallbackCwd?: string;
  /**
   * 每次 spawn agent 子进程前解析的额外环境变量（在 process.env 之后、workspace 变量之前合入）。
   * 用于把设置页的代理等配置注入子进程；按 spawn 时读取，天然「下次启动生效」。
   *
   * context 携带本次 spawn 的 workspace 标识三元组（workspacePath/workspaceIdentity/workspaceKey）。
   * Helper lifecycle 不再回收或重启已有 Agent。
   */
  resolveSpawnEnv?: (context: {
    workspacePath: string;
    workspaceIdentity?: string;
    workspaceKey: string;
  }) => Promise<Record<string, string | undefined>> | Record<string, string | undefined>;
  /**
   * 可选的外部 spawn admission hook。CUA 默认装配不再注入 Helper recovery gate，
   * 避免 Helper lifecycle 阻塞或间接重启 Agent；保留该通用 hook 供其他产品策略使用。
   */
  waitForSpawnAdmission?: (context: {
    workspacePath: string;
    workspaceIdentity?: string;
    workspaceKey: string;
    signal?: AbortSignal;
  }) => Promise<void> | void;
}

interface ManagedZCodeAgentProcess {
  client: ZCodeProtocolClient;
  child: ChildProcessWithoutNullStreams;
  runtimePid: number | undefined;
  unregisterNetworkCapture?: () => void;
  treeCleanup?: Promise<void>;
  exitDiagnosticsCompleted: Promise<void>;
  exited: boolean;
  firstCleanupReason?: AgentProcessCleanupReason;
  idleTimer?: ReturnType<typeof setTimeout>;
  readyAt?: number;
  readyReported: boolean;
  runtimeIdentity: ZCodeAgentRuntimeIdentity;
  runtimeInstanceId: string;
  spawned: boolean;
  startedAt: number;
  terminationIntent?: AgentProcessTerminationIntent;
  workspace: {
    workspacePath: string;
    workspaceIdentity?: string;
  };
}

type AgentProcessCleanupReason =
  | "idle-timeout"
  | "idle-timeout-retry"
  | "manager-dispose"
  | "manager-dispose-retry"
  | "protocol-close"
  | "workspace-dispose"
  | "workspace-dispose-retry";

interface AgentProcessTerminationIntent {
  kind: "expected";
  reason: Exclude<AgentProcessCleanupReason, "protocol-close">;
  requestedAt: number;
}

const E2E_COVERAGE_PRELOAD_SOURCE = `
const { takeCoverage } = require("node:v8");
const { writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const coverageDirectory = process.env.NODE_V8_COVERAGE;
let coverageFlushStarted = false;
for (const signal of process.platform === "win32"
  ? ["SIGINT", "SIGTERM"]
  : ["SIGINT", "SIGTERM", "SIGHUP"]) {
  const flushCoverage = () => {
    if (coverageFlushStarted) return;
    coverageFlushStarted = true;
    if (coverageDirectory) {
      writeFileSync(
        resolve(coverageDirectory, \`coverage-signal-\${process.pid}.marker\`),
        signal,
      );
    }
    try {
      takeCoverage();
    } catch (error) {
      if (coverageDirectory) {
        writeFileSync(
          resolve(coverageDirectory, \`coverage-signal-error-\${process.pid}.txt\`),
          error instanceof Error ? error.stack || error.message : String(error),
        );
      }
    }
    if (process.listenerCount(signal) !== 1) return;
    setTimeout(() => {
      process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129);
    }, 1000);
  };
  process.prependListener(signal, flushCoverage);
}
if (coverageDirectory) {
  writeFileSync(resolve(coverageDirectory, \`coverage-ready-\${process.pid}.marker\`), "");
}
`;

export function buildE2EAgentCoverageEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const artifactDir = env.ZCODE_E2E_ARTIFACT_DIR?.trim();
  if (env.ZCODE_E2E_COVERAGE !== "1" || !artifactDir) {
    return {};
  }
  const directory = resolve(artifactDir, "coverage", "raw", "cli");
  mkdirSync(directory, { recursive: true });
  const preloadPath = resolve(directory, "zcode-e2e-coverage-preload.cjs");
  // CLI bundle 未压缩时解析耗时可能超过 E2E 的早退窗口，普通 shutdown
  // handler 尚未注册就收到 SIGTERM。用 NODE_OPTIONS preload 在解析 bundle 前接管落盘。
  writeFileSync(preloadPath, E2E_COVERAGE_PRELOAD_SOURCE, "utf8");
  const requireOption = `--require=${JSON.stringify(preloadPath)}`;
  return {
    NODE_OPTIONS: [env.NODE_OPTIONS?.trim(), requireOption].filter(Boolean).join(" "),
    NODE_V8_COVERAGE: directory,
  };
}

/**
 * （CLI 重连重订边界）：同一 workspace 的 agent 进程被重建（显式重建/崩溃后
 * 首个 getClient 重新拉起）。v4 订阅（sessions-index/workspace-config/conversation）
 * 都活在 CLI 进程内存里，进程换代即失效——订阅方收到本事件后必须重发 subscribe。
 */
export interface ZCodeAgentRuntimeRestartedEvent {
  workspaceKey: string;
  runtimeIdentity: ZCodeAgentRuntimeIdentity;
}

export interface ZCodeAgentRuntimeLifecycleEvent extends RuntimeWorkspace {
  workspaceKey: string;
  runtimeIdentity: ZCodeAgentRuntimeIdentity;
  state: "available" | "unavailable";
}

/**
 * 当前 runtime 进程意外退出（不是回收、换代或关闭）。在 stderr 收齐、退出码可用之后发布，
 * 因此晚于同一进程的 unavailable；界面据此说明原因，状态收口仍以 CLI 投影为准。
 */
export interface ZCodeAgentRuntimeExitedEvent {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  runtimeIdentity: ZCodeAgentRuntimeIdentity;
  exitCode: number | null;
  signal: string | null;
  /** 退出码能确定的原因；目前只有 Windows 0xE0000008（系统可提交内存耗尽）。 */
  cause?: AgentProcessExitCause;
  exitedAt: number;
}

export interface ZCodeAgentRuntimeIdentity {
  generation: number;
  identity: string;
  processId?: number;
  workspaceKey: string;
  /** 进程泳道标识；chat 主泳道缺省为空。 */
  lane?: string;
}

interface ZCodeAgentSpawnPreflight {
  command: string;
  args: string[];
  requestedCwd: string;
  cwd: string;
  cwdSource: "command" | "workspace" | "workspace-fallback";
  commandPathKind: "absolute" | "path-search";
  commandExists: boolean | null;
  cwdExists: boolean;
}

const logger = createServiceLogger("zcode-agent");

// 仅复用文案；每个失败点仍独立创建 Error，保留原调用栈与取消原因。
const ALLOCATION_CANCELLED_MESSAGE = "ZCode agent workspace allocation was cancelled.";
const CONNECTION_UNAVAILABLE_MESSAGE = "ZCode agent workspace connection is unavailable.";
const START_CANCELLED_MESSAGE = "ZCode agent process start was cancelled.";
const MANAGER_DISPOSED_MESSAGE = "ZCode agent process manager is disposed.";
const STARTUP_CLEANUP_INCOMPLETE_MESSAGE = "ZCode agent startup cleanup is incomplete.";

function parseArgsJson(raw: string | undefined): string[] | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = JSON.parse(trimmed) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("ZCODE_AGENT_SERVER_ARGS_JSON must be a JSON string array");
  }
  return parsed;
}

function findUpward(relativePath: string): string | null {
  let current = process.cwd();
  while (true) {
    const candidate = join(current, relativePath);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function buildZCodeAgentSpawnPreflight(
  command: ZCodeAgentCommand,
  workspacePath: string,
  spawnFallbackCwd?: string,
): Promise<ZCodeAgentSpawnPreflight> {
  const commandPathKind = isAbsolute(command.command) ? "absolute" : "path-search";
  const requestedCwd = command.cwd ?? workspacePath;
  const {
    cwd,
    usedFallback: shouldUseWorkspaceFallback,
    cwdExists,
  } = await resolveZCodeAgentSpawnCwd({ requestedCwd, workspacePath, spawnFallbackCwd });
  return {
    command: command.command,
    args: command.args ?? [],
    requestedCwd,
    cwd,
    cwdSource: shouldUseWorkspaceFallback
      ? "workspace-fallback"
      : command.cwd === undefined
        ? "workspace"
        : "command",
    commandPathKind,
    // Node spawn 的 ENOENT 既可能来自 command 缺失，也可能来自 cwd 缺失。
    // 生产日志在 spawn 前同时记录两者可见性，避免把工作区路径丢失误判成自动更新丢 binary。
    commandExists: commandPathKind === "absolute" ? existsSync(command.command) : null,
    cwdExists,
  };
}

function resolveBundledWorkspaceZCodeAgentCommand(
  context: ZCodeAgentCommandResolverContext,
): ZCodeAgentCommand | null {
  const distEntrypoint = findUpward("apps/zcode-cli/packages/cli/dist/zcode.cjs");
  if (distEntrypoint) {
    const useBytecode =
      process.versions.electron && process.env.ZCODE_DESKTOP_AGENT_BYTECODE === "1";
    const entrypoint = useBytecode
      ? join(dirname(distEntrypoint), "zcode.bytecode.cjs")
      : distEntrypoint;
    // 此同步 command resolver 沿用既有 existsSync 契约；显式试验不能静默回退成 JS。
    if (useBytecode && !existsSync(entrypoint)) {
      throw new Error("桌面 Agent 字节码入口缺失，请运行 pnpm build:desktop-agent:bytecode");
    }
    return {
      command: process.execPath,
      args: [entrypoint, "app-server", "--stdio"],
      // Worker 与 Electron Node 子进程的 V8 snapshot 可不同；临时存储准备继续用 JS。
      storagePreparationEntry: distEntrypoint,
      cwd: context.workspacePath,
      // 桌面端 host 运行在 Electron utility process 中，process.execPath 指向 Electron Helper。
      // 这里显式启用 Node 运行模式，避免内置 zcode-agent 被当成 Electron/Chromium 子进程启动并卡在 GPU 初始化。
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
  }

  const sourceEntrypoint = findUpward("apps/zcode-cli/packages/cli/src/main.ts");
  const tsxEntrypoint = findUpward("node_modules/.bin/tsx");
  if (!sourceEntrypoint || !tsxEntrypoint) {
    return null;
  }
  return {
    command: tsxEntrypoint,
    args: [sourceEntrypoint, "app-server", "--stdio"],
    cwd: context.workspacePath,
  };
}

function resolveDeployedZCodeAgentBinaryCommand(
  context: ZCodeAgentCommandResolverContext,
): ZCodeAgentCommand | null {
  // 旧 resolver 只识别 ZCODE_AGENT_SERVER_COMMAND env 和 monorepo 源码树。
  // SSH 远端把 zcode-server.cjs 单文件部署到 ~/.zcode/server/，宿主进程的 cwd 不在仓库内、
  // env 也不会被 ssh exec 继承，即使 zcode-agent 已经部署到 ~/.zcode/server/agents/glm/，
  // resolver 也找不到，第一次 getClient 就抛 "ZCode agent server command is not configured"。
  // 这里复用 findZCodeAgentRuntimeBinary 的候选链（含 GLM_BINARY_PATH env、
  // packagedResourcesPath、~/.zcode/server/agents/glm、bundled-agents 等），
  // 把已部署的原生 binary 当成最终兜底，远端/桌面打包形态都能命中。
  const binaryPath = findZCodeAgentRuntimeBinary();
  if (!binaryPath) {
    return null;
  }
  return {
    command: binaryPath,
    args: ZCODE_AGENT_RUNTIME.spawnArgs,
    cwd: context.workspacePath,
  };
}

function resolveElectronRuntimeZCodeAgentCommand(
  context: ZCodeAgentCommandResolverContext,
): ZCodeAgentCommand | null {
  // 桌面打包态：host 跑在 Electron utility process 里，process.execPath 指向 Electron Helper，
  // 它内置的 Node runtime 与 zcode-cli 目标版本一致（Electron 41 = Node 24.x）。
  // 这里直接用 app 自带的 Electron Node 执行打进 resources/glm 的 zcode.cjs，
  // 不再随包内置一份独立 Node 二进制（体积从 ~180MB 降到 ~16MB，且跨平台同一份 JS）。
  // 用 process.versions.electron 作为闸门：远端 SSH/WSL host 由系统 Node 运行、没有 electron，
  // 会跳过这里继续走原生二进制兜底，桌面/远端两条链路互不影响。
  if (!process.versions.electron) {
    return null;
  }
  const bundlePath = findZCodeAgentRuntimeNodeBundle();
  if (!bundlePath) {
    return null;
  }
  return {
    command: process.execPath,
    args: [bundlePath, ...ZCODE_AGENT_RUNTIME.spawnArgs],
    storagePreparationEntry: bundlePath,
    cwd: context.workspacePath,
    // 关键：必须以纯 Node 模式启动，否则子进程会被当成 Electron/Chromium 子进程卡在 GPU 初始化。
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

export function resolveDefaultZCodeAgentCommand(
  context: ZCodeAgentCommandResolverContext,
): ZCodeAgentCommand | null {
  const command = process.env.ZCODE_AGENT_SERVER_COMMAND?.trim();
  if (command) {
    return applyPresentationSurfaceToCommand(
      {
        command,
        args: parseArgsJson(process.env.ZCODE_AGENT_SERVER_ARGS_JSON) ?? ["app-server", "--stdio"],
        cwd: process.env.ZCODE_AGENT_SERVER_CWD?.trim() || context.workspacePath,
      },
      context.presentationSurface,
    );
  }

  // 顺序：env 显式覆盖 → monorepo dev 源码/dist（dev 改源码立刻生效，不会被远端历史装的 native binary
  // 抢先匹配）→ 桌面打包态 Electron Node runtime 跑 zcode.cjs → 已部署 native binary（远端 SSH 兜底）。
  const bundled =
    resolveBundledWorkspaceZCodeAgentCommand(context) ??
    resolveElectronRuntimeZCodeAgentCommand(context);
  return applyPresentationSurfaceToCommand(
    bundled
      ? { ...bundled, supportsStorageStartup: true }
      : resolveDeployedZCodeAgentBinaryCommand(context),
    context.presentationSurface,
  );
}

function applyPresentationSurfaceToCommand(
  command: ZCodeAgentCommand | null,
  presentationSurface: ZCodeAgentCommandResolverContext["presentationSurface"],
): ZCodeAgentCommand | null {
  if (!command || presentationSurface !== "desktop") {
    return command;
  }

  const commandArgs = command.args ?? [];
  const args: string[] = [];
  for (let index = 0; index < commandArgs.length; index += 1) {
    const arg = commandArgs[index]!;
    if (arg === "--surface") {
      const nextArg = commandArgs[index + 1];
      // Bug 原因：旧逻辑无条件消费下一个 token，孤立的 --surface 会把后续
      // --stdio 等 option 一并吞掉，导致自定义 Agent 命令失去协议启动参数。
      // 只有明确的非 option value 才属于 --surface；其他 option 继续走原参数链路。
      if (nextArg !== undefined && !nextArg.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("--surface=")) {
      continue;
    }
    args.push(arg);
  }

  return {
    ...command,
    args: [...args, "--surface", "desktop"],
  };
}

export function wrapZCodeAgentCommandWithStdioTapDevProxy(
  command: ZCodeAgentCommand,
  workspaceKey: string,
): ZCodeAgentCommand {
  const tapState = readZCodeStdioTapDevState();
  if (!tapState.enabled) {
    return command;
  }

  const tapScript = findUpward("scripts/dev/zcode-stdio-tap.mjs");
  if (!tapScript) {
    logger.debug(undefined, "ZCode stdio tap proxy enabled but script not found");
    return command;
  }

  // 开发态 raw stdio 帧数据量和消息流同级，不能打进普通 info 日志。
  // 这里只在显式开关打开时用旁路 proxy 写盘，生产构建和默认开发路径都不受影响。
  return {
    supportsStorageStartup: command.supportsStorageStartup,
    command: process.execPath,
    args: [
      tapScript,
      "--workspace-key",
      workspaceKey,
      "--log-dir",
      tapState.logDir,
      "--",
      command.command,
      ...(command.args ?? []),
    ],
    cwd: command.cwd,
    env: {
      ...command.env,
      ELECTRON_RUN_AS_NODE: "1",
    },
  };
}

// 进程句柄先于协议回调反映退出；超时、无观察者和存储准备中都不是进程死亡证据。
function isWorkerHealthy(managed: ManagedZCodeAgentProcess): boolean {
  return !managed.firstCleanupReason && !managed.exited && !managed.client.isDisposed &&
    !managed.child.killed && managed.child.exitCode == null && managed.child.signalCode == null;
}

/** 仅在尚未 spawn，或已由 ownedProcesses 接管且失败会走统一清理时允许中断等待。
 * Windows helper 交付本身不能 race 掉，否则迟到的 Job 将失去 owner。
 */
async function waitForAllocation<T>(signal: AbortSignal, value: T | Promise<T>): Promise<T> {
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([cancelled.promise, value]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// 仅限制项目归属、命令解析和 spawn 前准入；到期只撤销本次分配，不能据此终止运行中的 Worker。
const ALLOCATION_BUDGET_MS = 30_000;
function limitAllocation(controller: AbortController): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    controller.abort(new Error("ZCode agent workspace allocation timed out."));
  }, ALLOCATION_BUDGET_MS);
  timer.unref?.();
  return timer;
}

// Host 给正常关闭阶段 3500ms；POSIX 覆盖率模式的 transport 另有 5000ms EOF 宽限。
const CLEANUP_BUDGET_MS = process.platform !== "win32" && process.env.ZCODE_E2E_COVERAGE === "1"
  ? 6_500
  : 3_250;

/** 截止时间只约束等待方；到期不证明进程死亡，不撤销归属，也不给重试续期。 */
async function waitForCleanup<T>(work: Promise<T>, deadlineAtMs: number): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => expired.reject(new Error("ZCode agent process cleanup deadline exceeded.")),
    Math.max(0, deadlineAtMs - Date.now()),
  );
  try {
    return await Promise.race([work, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// 早于 Main 的 30s 探测截止；存储启动通知可以暂停普通 RPC 计时，但不能挂住观察请求。
const IDLE_PROBE_TIMEOUT_MS = 25_000;
const probingWorkers = new WeakSet<ZCodeProtocolClient>();

function canProbeWorker(client: ZCodeProtocolClient): boolean {
  return !client.isDisposed && !client.storageStartup.isWaiting && !client.hasPendingOperations;
}

/** 只问当前 CLI，不拉起、不续期、不把未知结果降级为空闲。调用方还需复核整批实例。 */
export async function checkWorkerIdle(client: ZCodeProtocolClient): Promise<boolean> {
  // 新一次 detach 不得借用旧探测的肯定回执；重叠时本轮保留，避免叠加挂起的 RPC。
  if (!canProbeWorker(client) || probingWorkers.has(client)) return false;
  probingWorkers.add(client);
  const revision = client.operationRevision;
  const deadlineAtMs = Date.now() + IDLE_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IDLE_PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const { idle } = await client.request(
      zcodeProtocolMethods.workspaceCheckIdle,
      {},
      workspaceCheckIdleResultSchema,
      { lifecycle: "observation", invalidateConnectionOnTimeout: false, signal: controller.signal },
    );
    return (
      idle === true &&
      !controller.signal.aborted &&
      Date.now() < deadlineAtMs &&
      client.operationRevision === revision &&
      canProbeWorker(client)
    );
  } catch (error) {
    logger.warn(undefined, "ZCode agent idle probe failed; retaining worker", {
      errorName: getLogErrorName(error),
    });
    return false;
  } finally {
    clearTimeout(timer);
    probingWorkers.delete(client);
  }
}

export class ZCodeAgentProcessManager {
  private readonly bindings = new Map<string, RuntimeBinding>();
  private readonly bindingFlights = new Map<string, WorkspaceAllocation>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly useSharedTaskRuntime: ZCodeAgentProcessManagerOptions["useSharedTaskRuntime"];
  private readonly processesByWorkspaceKey = new Map<string, ManagedZCodeAgentProcess>();
  private readonly ownedProcesses = new Set<ManagedZCodeAgentProcess>();
  private readonly startingByWorkspaceKey = new Map<string, RuntimeStart>();
  private readonly runtimeGenerationByWorkspaceKey = new Map<string, number>();
  private readonly publishedGenerationByWorkspaceKey = new Map<string, number>();
  private acquisitionCount = 0;
  private activityRevision = 0;
  private readonly storageStartupEmitter = new Emitter<{
    workspaceKey: string;
    snapshot: ZCodeAgentStorageStartupSnapshot;
  }>();
  readonly onStorageStartupChanged = this.storageStartupEmitter.event;

  getStorageStartupState(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  }): ZCodeAgentStorageStartupSnapshot | null {
    const binding = this.bindings.get(resolveWorkspaceKey(params));
    if (!binding?.runtimeIdentity || binding.unavailable) return null;
    if (!sameRuntimeWorkspace(binding.workspace, params)) return null;
    const managed = this.processesByWorkspaceKey.get(binding.processKey);
    return managed?.runtimeIdentity.identity === binding.runtimeIdentity.identity && this.isCurrent(managed)
      ? {
          generation: binding.runtimeIdentity.generation,
          state: managed.client.storageStartup.snapshot ?? null,
        }
      : null;
  }

  private readonly commandResolver: ZCodeAgentCommandResolver;
  private readonly presentationSurface: ZCodeAgentProcessManagerOptions["presentationSurface"];
  private readonly requestTimeoutMs: number | undefined;
  private readonly processLifecycleReporter: RuntimeProcessLifecycleReporter | undefined;
  private readonly resolveSpawnEnv: ZCodeAgentProcessManagerOptions["resolveSpawnEnv"];
  private readonly waitForSpawnAdmission: ZCodeAgentProcessManagerOptions["waitForSpawnAdmission"];
  private readonly spawnFallbackCwd: string | undefined;
  private readonly lane: string | undefined;
  private readonly idleTimeoutMs: number | undefined;
  private readonly eventDelivery: Array<() => void> = [];
  private readonly runtimeRestartedEmitter = new Emitter<ZCodeAgentRuntimeRestartedEvent>();
  private readonly runtimeLifecycleEmitter = new Emitter<ZCodeAgentRuntimeLifecycleEvent>();
  private readonly runtimeExitedEmitter = new Emitter<ZCodeAgentRuntimeExitedEvent>();
  private disposeAllInFlight: Promise<void> | undefined;
  private disposed = false;

  /** 进程换代通知（generation>1 时触发）；v4 订阅方据此重订，见 ZCodeAgentRuntimeRestartedEvent。 */
  readonly onRuntimeRestarted = this.runtimeRestartedEmitter.event;
  /** 进程真实 spawn 后 available，当前 protocol client 关闭后 unavailable。 */
  readonly onRuntimeLifecycle = this.runtimeLifecycleEmitter.event;
  /** 主泳道 runtime 意外退出；只在 terminationKind=unexpected 时发布。 */
  readonly onRuntimeExited = this.runtimeExitedEmitter.event;

  constructor(options?: ZCodeAgentProcessManagerOptions) {
    this.useSharedTaskRuntime = options?.useSharedTaskRuntime;
    this.commandResolver = options?.commandResolver ?? resolveDefaultZCodeAgentCommand;
    this.presentationSurface = options?.presentationSurface;
    this.requestTimeoutMs = options?.requestTimeoutMs;
    this.processLifecycleReporter = options?.processLifecycleReporter;
    this.resolveSpawnEnv = options?.resolveSpawnEnv;
    this.waitForSpawnAdmission = options?.waitForSpawnAdmission;
    this.spawnFallbackCwd = options?.spawnFallbackCwd;
    this.lane = options?.lane?.trim() || undefined;
    this.idleTimeoutMs =
      (this.lane === "plugin" || this.lane === "mcp-status") &&
      options?.idleTimeoutMs && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : undefined;
  }

  private isCurrent(managed: ManagedZCodeAgentProcess): boolean {
    const key = managed.runtimeIdentity.workspaceKey;
    return (
      !this.disposed &&
      this.ownedProcesses.has(managed) &&
      this.processesByWorkspaceKey.get(key) === managed &&
      !this.closing.has(key) &&
      managed.spawned &&
      isWorkerHealthy(managed) &&
      !this.startingByWorkspaceKey.get(key)?.controller.signal.aborted
    );
  }

  /** 观察者不启动进程。前后两次仅比较数量会漏掉等量换代及中途开始又结束的请求。 */
  captureIdleProbe(): {
    clients: readonly ZCodeProtocolClient[];
    isCurrent: () => boolean;
  } | undefined {
    const revision = this.activityRevision;
    const deadlineAtMs = Date.now() + IDLE_PROBE_TIMEOUT_MS;
    const workers = [...this.ownedProcesses].map((managed) => ({
      managed,
      revision: managed.client.operationRevision,
    }));
    const isCurrent = () =>
      !this.disposed &&
      Date.now() < deadlineAtMs &&
      this.activityRevision === revision &&
      this.acquisitionCount === 0 &&
      this.bindingFlights.size === 0 &&
      this.startingByWorkspaceKey.size === 0 &&
      this.closing.size === 0 &&
      this.ownedProcesses.size === workers.length &&
      this.processesByWorkspaceKey.size === workers.length &&
      workers.every(({ managed, revision: clientRevision }) =>
        this.isCurrent(managed) &&
        managed.spawned &&
        canProbeWorker(managed.client) &&
        managed.client.operationRevision === clientRevision,
      );
    return isCurrent() ? { clients: workers.map(({ managed }) => managed.client), isCurrent } : undefined;
  }

  private processKey(params: RuntimeWorkspace): string {
    return (
      this.bindings.get(resolveWorkspaceKey(params))?.processKey ?? resolveWorkspaceKey(params)
    );
  }

  private cancelBinding(key: string): void {
    const flight = this.bindingFlights.get(key);
    if (!flight) return;
    this.bindingFlights.delete(key);
    flight.controller.abort(new Error(ALLOCATION_CANCELLED_MESSAGE));
  }

  private async bind(params: RuntimeWorkspace): Promise<RuntimeBinding> {
    const key = resolveWorkspaceKey(params);
    const pending = this.bindingFlights.get(key);
    if (pending) return pending.promise;
    const controller = new AbortController();
    const assertCurrent = () => {
      controller.signal.throwIfAborted();
      if (this.disposed || this.bindingFlights.get(key) !== flight) {
        throw new Error(ALLOCATION_CANCELLED_MESSAGE);
      }
    };
    // 等旧树清理后必须重读项目归属。等待取消中的启动和旧树核验共用一次恢复预算，
    // 否则多个共享工作区轮流重建时，同一次获取可以无限续期甚至再清理后继实例。
    const allocation = Promise.resolve().then(async () => {
      let recoveryDeadline: number | undefined;
      for (;;) {
        assertCurrent();
        const existing = this.bindings.get(key);
        const shared =
          !existing && !params.workspaceIdentity?.trim() && !params.remoteSessionId &&
          (await this.useSharedTaskRuntime?.(params));
        assertCurrent();
        const processKey = existing?.processKey ?? (shared ? SHARED_TASK_RUNTIME_KEY : key);
        const start = this.startingByWorkspaceKey.get(processKey);
        const deadline = recoveryDeadline ?? Date.now() + CLEANUP_BUDGET_MS;
        if (Date.now() >= deadline) throw new Error("ZCode agent recovery deadline exceeded.");
        // 启动中的树也会先崩溃再结算启动 Promise；不能让新请求加入已退役的那一代。
        if (start && (start.controller.signal.aborted || start.managed?.firstCleanupReason)) {
          recoveryDeadline = deadline;
          await waitForCleanup(Promise.allSettled([start.promise]), deadline);
          continue;
        }
        const closing = this.recoverRetiredProcess(processKey, deadline);
        if (closing) {
          recoveryDeadline = deadline;
          await waitForCleanup(closing, deadline);
          continue;
        }
        if (existing) return existing;
        const binding = {
          workspace: {
            workspacePath: params.workspacePath,
            ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
          },
          processKey,
        };
        this.bindings.set(key, binding);
        return binding;
      }
    });
    const flight: WorkspaceAllocation = {
      workspace: params,
      controller,
      promise: waitForAllocation(controller.signal, allocation),
    };
    this.bindingFlights.set(key, flight);
    const timer = limitAllocation(controller);
    try {
      return await flight.promise;
    } finally {
      clearTimeout(timer);
      if (this.bindingFlights.get(key) === flight) this.bindingFlights.delete(key);
    }
  }

  isSharedRuntime(params: RuntimeWorkspace): boolean {
    return this.processKey(params) === SHARED_TASK_RUNTIME_KEY;
  }

  private assertWorkspaceRoute(params: RuntimeWorkspace): void {
    const key = resolveWorkspaceKey(params);
    // 未分配完成时也有明确的发起路由；旧端口不能按逻辑键中断新端的分配。
    const route = this.bindings.get(key)?.workspace ?? this.bindingFlights.get(key)?.workspace;
    if (route && !sameRuntimeWorkspace(route, params)) {
      throw new Error(CONNECTION_UNAVAILABLE_MESSAGE);
    }
  }

  /** 未发布或尚在收尾的工作区也不能交给管理进程代删；不触发分配和进程启动。 */
  hasWorkspaceAllocation(params: RuntimeWorkspace): boolean {
    const key = resolveWorkspaceKey(params);
    return this.bindings.has(key) || this.bindingFlights.has(key);
  }

  getRuntimeWorkspaces(params: RuntimeWorkspace): RuntimeWorkspace[] {
    this.assertWorkspaceRoute(params);
    const key = this.processKey(params);
    return [...this.bindings.values()]
      .filter((entry) => entry.processKey === key)
      .map((entry) => entry.workspace);
  }

  private publishEvent<T>(emitter: Emitter<T>, event: T): void {
    // Emitter 同步重入：首个 available 监听器触发重建时，后面的监听器也必须先收到
    // available 再收到 unavailable。封写仍同步生效，只把嵌套通知排到本次分发之后。
    this.eventDelivery.push(() => emitter.fire(event));
    if (this.eventDelivery.length > 1) return;
    try {
      for (const deliver of this.eventDelivery) {
        try {
          deliver();
        } catch (error) {
          // 不能从 child 的 exit 监听器抛出，否则后面的诊断回调永远收不到事件。
          logger.warn(undefined, "ZCode agent runtime event listener failed", {
            errorName: getLogErrorName(error),
          });
        }
      }
    } finally {
      this.eventDelivery.length = 0;
    }
  }

  private publishAvailable(managed: ManagedZCodeAgentProcess, binding: RuntimeBinding): void {
    if (!managed.spawned || !this.isCurrent(managed) || binding.runtimeIdentity) return;
    const workspaceKey = resolveWorkspaceKey(binding.workspace);
    if (this.bindings.get(workspaceKey) !== binding) return;
    // 共享与独占进程之间切换时，两棵树的物理 generation 可能相同。订阅方按
    // 逻辑工作区比较代次，首次发布才递增；物理实例另用不可复用的 UUID 标识。
    const generation = (this.publishedGenerationByWorkspaceKey.get(workspaceKey) ?? 0) + 1;
    this.publishedGenerationByWorkspaceKey.set(workspaceKey, generation);
    const runtimeIdentity = Object.freeze({ ...managed.runtimeIdentity, workspaceKey, generation });
    binding.runtimeIdentity = runtimeIdentity;
    // 新加入共享进程的 workspace 也必须收到 available，供被动索引订阅连接。
    this.publishEvent(this.runtimeLifecycleEmitter, {
      ...binding.workspace,
      workspaceKey,
      runtimeIdentity,
      state: "available",
    });
    if (runtimeIdentity.generation > 1 && this.isCurrent(managed) && !binding.unavailable)
      this.publishEvent(this.runtimeRestartedEmitter, { workspaceKey, runtimeIdentity });
  }

  private reportProcessLifecycle(
    callback: (reporter: RuntimeProcessLifecycleReporter) => void,
  ): void {
    const reporter = this.processLifecycleReporter;
    if (!reporter) {
      return;
    }

    try {
      callback(reporter);
    } catch (error) {
      // 进程生命周期上报是旁路观测，临时失败不得阻断 agent 启动或回收。
      logger.warn(undefined, "ZCode agent process lifecycle reporter failed", {
        errorName: getLogErrorName(error),
      });
    }
  }

  private clearIdleTimer(managed: ManagedZCodeAgentProcess): void {
    if (managed.idleTimer) {
      clearTimeout(managed.idleTimer);
      delete managed.idleTimer;
    }
  }

  /** 专用控制面也可能有长操作。TTL 只是开始探测的时刻，不是强制退出期限。 */
  private scheduleIdleReclaim(workspaceKey: string, managed: ManagedZCodeAgentProcess): void {
    if (!this.idleTimeoutMs || !managed.spawned || !this.isCurrent(managed)) return;
    this.clearIdleTimer(managed);
    const timer = setTimeout(() => {
      if (managed.idleTimer !== timer) return;
      delete managed.idleTimer;
      void this.reclaimIfIdle(workspaceKey, managed).catch((error) => {
        logger.warn(undefined, "ZCode agent idle reclamation did not complete", {
          workspaceKey,
          errorName: getLogErrorName(error),
        });
      });
    }, this.idleTimeoutMs);
    timer.unref?.();
    managed.idleTimer = timer;
  }

  private async reclaimIfIdle(workspaceKey: string, managed: ManagedZCodeAgentProcess): Promise<void> {
    if (!this.isCurrent(managed)) return;
    const probe = this.captureIdleProbe();
    // 一条控制泳道也可能托管多个工作区。没有在飞 RPC 并不代表后台任务、审批和发布已排空。
    const idle = probe && (await Promise.all(probe.clients.map(checkWorkerIdle))).every(Boolean);
    if (!idle || !probe?.isCurrent() || !this.isCurrent(managed) || managed.idleTimer) {
      // 用户操作已经另起一轮计时的，不让旧探测覆盖新窗口。
      if (!managed.idleTimer) this.scheduleIdleReclaim(workspaceKey, managed);
      return;
    }
    // 最终复核与撤销可用性之间不得 await；后续获取连接只能等待旧树收口。
    await this.cleanupManagedProcessWithRetry(managed, "idle-timeout", "idle-timeout-retry", "idle timeout");
  }

  private recordTerminationIntent(
    managed: ManagedZCodeAgentProcess,
    reason: AgentProcessCleanupReason,
  ): void {
    if (managed.firstCleanupReason) {
      return;
    }
    managed.firstCleanupReason = reason;
    if (reason === "protocol-close") {
      return;
    }
    // protocol close 可能是 Agent 崩溃的结果，只有 Host 主动发起的回收
    // 才能建立退出意图。首次 cleanup 原因是根因事实，后续 app quit 等幂等回收不能
    // 把已经发生的异常 protocol close 改写成 expected。
    managed.terminationIntent = {
      kind: "expected",
      reason,
      requestedAt: Date.now(),
    };
  }

  private reportRuntimeUnavailable(managed: ManagedZCodeAgentProcess): void {
    for (const binding of this.bindings.values()) {
      if (binding.processKey !== managed.runtimeIdentity.workspaceKey) continue;
      const workspaceKey = resolveWorkspaceKey(binding.workspace);
      const runtimeIdentity = binding.runtimeIdentity;
      if (binding.unavailable || runtimeIdentity?.identity !== managed.runtimeIdentity.identity) continue;
      binding.unavailable = true;
      this.publishEvent(this.runtimeLifecycleEmitter, {
        ...binding.workspace,
        workspaceKey,
        runtimeIdentity,
        state: "unavailable",
      });
    }
  }

  private reportRuntimeExited(
    managed: ManagedZCodeAgentProcess,
    exit: { code: number | null; signal: string | null; endedAt: number },
  ): void {
    const cause = classifyAgentProcessExitCause(exit.code);
    for (const binding of this.bindings.values()) {
      // stderr 排空可能晚于 logical workspace 换绑，不能按相同 processKey 猜测退出归属。
      const runtimeIdentity = binding.runtimeIdentity;
      if (!binding.unavailable || runtimeIdentity?.identity !== managed.runtimeInstanceId) continue;
      const workspaceKey = resolveWorkspaceKey(binding.workspace);
      this.publishEvent(this.runtimeExitedEmitter, {
        ...binding.workspace,
        workspaceKey,
        runtimeIdentity,
        exitCode: exit.code,
        signal: exit.signal,
        ...(cause ? { cause } : {}),
        exitedAt: exit.endedAt,
      });
    }
  }

  private reportRuntimeReady(managed: ManagedZCodeAgentProcess): void {
    if (
      !managed.spawned ||
      managed.exited ||
      managed.readyReported ||
      managed.readyAt == null ||
      typeof managed.runtimePid !== "number"
    ) {
      return;
    }
    managed.readyReported = true;
    this.reportProcessLifecycle((reporter) =>
      reporter.onReady?.({
        pid: managed.runtimePid!,
        provider: ZCODE_AGENT_PROVIDER,
        ...(this.lane ? { lane: this.lane } : {}),
        workspacePath: managed.workspace.workspacePath,
        readyAt: managed.readyAt!,
        startupDurationMs: Math.max(0, managed.readyAt! - managed.startedAt),
        runtimeGeneration: managed.runtimeIdentity.generation,
        runtimeInstanceId: managed.runtimeInstanceId,
      }),
    );
  }

  private async cleanupManagedProcess(
    managed: ManagedZCodeAgentProcess,
    reason: AgentProcessCleanupReason,
    deadlineAtMs: number,
  ): Promise<void> {
    // closing 是唯一的关闭 flight。POSIX 也要限制等待，不能因缺失 exit 事件永久卡住；
    // 迟到的 transport 完成只结算原 Promise，不能直接释放归属或修改下一代绑定。
    // 树已清空而诊断迟到时只补等诊断，不能再按旧进程组重复发终止信号。
    managed.treeCleanup ??= managed.client.disposeAndWait({ deadlineAtMs }).catch((error) => {
      delete managed.treeCleanup;
      throw error;
    });
    const drained = managed.treeCleanup.then(() => managed.exitDiagnosticsCompleted);
    await waitForCleanup(drained, deadlineAtMs);
    logger.info(undefined, "ZCode agent process cleanup completed", {
      workspaceKey: managed.runtimeIdentity.workspaceKey,
      pid: managed.runtimePid,
      runtimeIdentity: managed.runtimeIdentity.identity,
      reason,
    });
  }

  private async cleanupManagedProcessForShutdown(managed: ManagedZCodeAgentProcess): Promise<void> {
    await this.cleanupManagedProcessWithRetry(
      managed,
      "manager-dispose",
      "manager-dispose-retry",
      "manager dispose",
    );
  }

  private cleanupManagedProcessWithRetry(
    managed: ManagedZCodeAgentProcess,
    reason: AgentProcessCleanupReason,
    retryReason: AgentProcessCleanupReason,
    retryScope: string,
    deadlineAtMs = Date.now() + CLEANUP_BUDGET_MS,
  ): Promise<void> {
    const processKey = managed.runtimeIdentity.workspaceKey;
    // 旧 close/exit 回调即使晚于新一轮启动，也不能按相同 key 接管后继的关闭屏障。
    if (!this.ownedProcesses.has(managed)) return Promise.resolve();
    const existing = this.closing.get(processKey);
    if (existing) return existing;
    const retiringBindings = [...this.bindings].filter(([, binding]) =>
      binding.processKey === processKey &&
      (!binding.runtimeIdentity || binding.runtimeIdentity.identity === managed.runtimeInstanceId),
    );
    // stopAdmission 会同步通知存储和连接观察者，必须在回调重入前撤销当前实例、登记屏障。
    this.activityRevision += 1;
    this.recordTerminationIntent(managed, reason);
    this.clearIdleTimer(managed);
    if (this.processesByWorkspaceKey.get(processKey) === managed) {
      this.processesByWorkspaceKey.delete(processKey);
    }
    const flight = Promise.resolve()
      .then(() =>
        this.performCleanupManagedProcessWithRetry(managed, reason, retryReason, retryScope, deadlineAtMs),
      )
      .then(() => {
        if (this.closing.get(processKey) !== flight) return;
        this.ownedProcesses.delete(managed);
        for (const [key, binding] of retiringBindings) {
          if (this.bindings.get(key) === binding) this.bindings.delete(key);
        }
      })
      .finally(() => {
        // 清理失败的 Promise 不能永久阻塞普通重连。旧树归属由 ownedProcesses
        // 保留；下一次主动请求重新核验，确认清理完成后才释放绑定并启动新树。
        if (this.closing.get(processKey) === flight) this.closing.delete(processKey);
      });
    this.closing.set(processKey, flight);
    managed.client.stopAdmission();
    try {
      managed.unregisterNetworkCapture?.();
    } catch (error) {
      logger.warn(undefined, "ZCode agent capture cleanup failed", {
        errorName: getLogErrorName(error),
      });
    }
    delete managed.unregisterNetworkCapture;
    this.reportRuntimeUnavailable(managed);
    return flight;
  }

  private recoverRetiredProcess(processKey: string, deadlineAtMs: number): Promise<void> | undefined {
    const closing = this.closing.get(processKey);
    if (closing) return closing;
    const active = this.processesByWorkspaceKey.get(processKey);
    const starting = this.startingByWorkspaceKey.get(processKey)?.managed;
    // 并发获取时，未发布的启动句柄仍由原 flight 监管；不能因为 current map 缺席就误杀。
    const retired = [...this.ownedProcesses].find(
      (managed) =>
        managed.runtimeIdentity.workspaceKey === processKey &&
        ((managed !== active && managed !== starting) || !isWorkerHealthy(managed)),
    );
    return retired
      ? this.cleanupManagedProcessWithRetry(
          retired,
          "protocol-close",
          "protocol-close",
          "connection recovery",
          deadlineAtMs,
        )
      : undefined;
  }

  private async performCleanupManagedProcessWithRetry(
    managed: ManagedZCodeAgentProcess,
    reason: AgentProcessCleanupReason,
    retryReason: AgentProcessCleanupReason,
    retryScope: string,
    deadlineAtMs: number,
  ): Promise<void> {
    // 核验失败时仅在原预算内重试一次。到期仍由 ownedProcesses 保留原树，不续期强杀。
    for (const [attempt, stage] of [reason, retryReason].entries()) {
      try {
        await this.cleanupManagedProcess(managed, stage, deadlineAtMs);
        return;
      } catch (error) {
        const details = {
          workspaceKey: managed.runtimeIdentity.workspaceKey,
          pid: managed.runtimePid,
          runtimeIdentity: managed.runtimeIdentity.identity,
          reason: stage,
          retryScope,
          error,
        };
        if (attempt > 0 || Date.now() >= deadlineAtMs) {
          logger.error(undefined, "ZCode agent process cleanup failed", details);
          throw error;
        }
        logger.warn(undefined, `ZCode agent process cleanup retrying during ${retryScope}`, details);
      }
    }
  }

  async getClient(input: RuntimeWorkspace): Promise<ZCodeProtocolClient> {
    if (this.disposed) throw new Error(MANAGER_DISPOSED_MESSAGE);
    // 分配只保存路由快照；既不能保留调用载荷，也不能在等待项目判定后被改指到另一个连接。
    const { workspacePath, workspaceIdentity, remoteSessionId } = input;
    const params = { workspacePath, workspaceIdentity, remoteSessionId };
    this.assertWorkspaceRoute(params);
    this.activityRevision += 1;
    this.acquisitionCount += 1;
    try {
      const key = resolveWorkspaceKey(params);
      const binding = await this.bind(params);
      const processKey = binding.processKey;
      // 同身份并发打开可以合并分配，但不能把先到者的远端连接借给旧端口或本地请求。
      if (!sameRuntimeWorkspace(binding.workspace, params)) {
        throw new Error(CONNECTION_UNAVAILABLE_MESSAGE);
      }
      if (this.disposed || this.bindings.get(key) !== binding || this.closing.has(processKey)) {
        throw new Error(ALLOCATION_CANCELLED_MESSAGE);
      }
      // Windows 的 Job ready/start 之间已经登记了受管子进程，但还不能发命令。
      // 先复用完整的启动 flight，绝不能把仅用于监管的半启动 client 提前借出。
      const starting = this.startingByWorkspaceKey.get(processKey);
      const existing = this.processesByWorkspaceKey.get(processKey);
      let managed: ManagedZCodeAgentProcess;
      if (starting) managed = await starting.promise;
      else if (existing) managed = existing;
      else {
        // bind 返回到本 continuation 之间旧树可能已经退役并清理失败，不能越过 ownership。
        if ([...this.ownedProcesses].some((item) => item.runtimeIdentity.workspaceKey === processKey)) {
          throw new Error("ZCode agent process cleanup is incomplete.");
        }
        managed = await this.startBoundProcess(binding);
      }
      this.publishAvailable(managed, binding);
      if (
        !managed.spawned || !this.isCurrent(managed) || this.bindings.get(key) !== binding ||
        binding.runtimeIdentity?.identity !== managed.runtimeIdentity.identity || binding.unavailable
      ) {
        throw new Error(START_CANCELLED_MESSAGE);
      }
      return managed.client;
    } finally {
      this.acquisitionCount -= 1;
    }
  }

  private startBoundProcess(binding: RuntimeBinding): Promise<ManagedZCodeAgentProcess> {
    const { processKey, workspace } = binding;
    // 先登记再调用 resolver，兼容 resolver 同步触发 dispose / 重入获取的情况。
    const controller = new AbortController();
    const allocationTimer = limitAllocation(controller);
    const start: RuntimeStart = {
      controller,
      promise: Promise.resolve()
        .then(() => this.startClient(
          processKey === SHARED_TASK_RUNTIME_KEY ? { workspacePath: getZCodeDataRootDir() } : workspace,
          processKey,
          start,
          allocationTimer,
        ))
        .finally(() => {
          clearTimeout(allocationTimer);
          if (this.startingByWorkspaceKey.get(processKey) !== start) return;
          this.startingByWorkspaceKey.delete(processKey);
          this.releaseUnusedBindings(processKey);
        }),
    };
    this.startingByWorkspaceKey.set(processKey, start);
    return start.promise;
  }

  private releaseUnusedBindings(processKey: string): void {
    if (this.startingByWorkspaceKey.has(processKey) || this.processesByWorkspaceKey.has(processKey) ||
      [...this.ownedProcesses].some((item) => item.runtimeIdentity.workspaceKey === processKey)) return;
    for (const [key, binding] of this.bindings) {
      if (binding.processKey === processKey && !binding.runtimeIdentity) this.bindings.delete(key);
    }
  }

  /**
   * 只读取已经登记的 runtime client；被动 observer 使用本入口避免 getClient 的隐式 spawn。
   */
  getExistingClient(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  }): ZCodeProtocolClient | undefined {
    const binding = this.bindings.get(resolveWorkspaceKey(params));
    if (!binding?.runtimeIdentity || binding.unavailable) return undefined;
    // 同一 identity 下也可能存在不同远端连接；旧连接不能借给新连接，避免迟到回包
    // 继续落到后继 attachment。调用方未携带 remoteSessionId 时只匹配本地 Worker。
    if (!sameRuntimeWorkspace(binding.workspace, params)) {
      return undefined;
    }
    const managed = this.processesByWorkspaceKey.get(binding.processKey);
    return managed?.spawned && this.isCurrent(managed) &&
      binding.runtimeIdentity.identity === managed.runtimeIdentity.identity
      ? managed.client
      : undefined;
  }

  /** 资源管理器：当前仍存活的受管 runtime（pid + workspace + client） */
  listManagedProcesses(): Array<{
    pid: number;
    workspacePath: string;
    workspaceIdentity?: string;
    lane?: string;
    client: ZCodeProtocolClient;
  }> {
    const result: Array<{
      pid: number;
      workspacePath: string;
      workspaceIdentity?: string;
      lane?: string;
      client: ZCodeProtocolClient;
    }> = [];
    for (const managed of this.processesByWorkspaceKey.values()) {
      if (!managed.spawned || !this.isCurrent(managed) || typeof managed.runtimePid !== "number")
        continue;
      result.push({
        pid: managed.runtimePid,
        workspacePath: managed.workspace.workspacePath,
        ...(managed.workspace.workspaceIdentity
          ? { workspaceIdentity: managed.workspace.workspaceIdentity }
          : {}),
        ...(this.lane ? { lane: this.lane } : {}),
        client: managed.client,
      });
    }
    return result;
  }

  /** Agent service 首次通过 provider/model 门禁后调用；同一 runtime 只上报一次。 */
  markReady(
    params: RuntimeWorkspace,
    client: ZCodeProtocolClient,
  ): void {
    const managed = this.processesByWorkspaceKey.get(this.processKey(params));
    if (!managed || managed.readyAt != null || this.getExistingClient(params) !== client) {
      return;
    }
    // provider 准备期间可能已换代，只给仍可借出的原实例报 ready。
    managed.readyAt = Date.now();
    this.reportRuntimeReady(managed);
  }

  private async startClient(
    params: RuntimeWorkspace,
    workspaceKey: string,
    start: RuntimeStart,
    allocationTimer: ReturnType<typeof setTimeout>,
  ): Promise<ManagedZCodeAgentProcess> {
    const admissionSignal = start.controller.signal;
    const assertAdmission = () => {
      admissionSignal.throwIfAborted();
      // Windows ready → start 之间仅有监管权，不能为复核启动把半成品提前登记为可用进程。
      const managed = start.managed;
      if (this.disposed || this.startingByWorkspaceKey.get(workspaceKey) !== start ||
        (managed && (!this.ownedProcesses.has(managed) || !isWorkerHealthy(managed) ||
          (managed.spawned && !this.isCurrent(managed))))) {
        throw new Error(START_CANCELLED_MESSAGE);
      }
    };
    assertAdmission();
    const startStartedAt = Date.now();
    const resolveCommandStartedAt = Date.now();
    const command = await waitForAllocation(admissionSignal, this.commandResolver({
      ...params,
      ...(this.presentationSurface ? { presentationSurface: this.presentationSurface } : {}),
      workspaceKey,
    }));
    const resolveCommandDurationMs = Date.now() - resolveCommandStartedAt;
    if (!command) {
      throw new Error(
        "ZCode agent server command is not configured. Set ZCODE_AGENT_SERVER_COMMAND before integration.",
      );
    }
    assertAdmission();
    const effectiveCommand = wrapZCodeAgentCommandWithStdioTapDevProxy(command, workspaceKey);
    logger.info(undefined, "ZCode agent command resolved", {
      workspaceKey,
      command: command.command,
      effectiveCommand: effectiveCommand.command,
      resolveCommandDurationMs,
    });

    // Helper recovery 可能在 command resolve 期间开始；先等待一次，确保 env 解析使用
    // recovery 后的 broker 凭据，而不是把旧状态带到 spawn 边界。
    await waitForAllocation(
      admissionSignal,
      this.waitForSpawnAdmission?.({ ...params, workspaceKey, signal: admissionSignal }),
    );

    // 设置页代理等运行时 env 在 process.env 之后合入（覆盖继承的同名 shell 变量），
    // 但仍让 command.env（部署特定）保持最高优先级。
    assertAdmission();
    const spawnEnv = await waitForAllocation(
      admissionSignal,
      this.resolveSpawnEnv?.({ ...params, workspaceKey }),
    );
    assertAdmission();
    // cwd 探测也让出事件循环，必须放在最终 admission 与销毁/代际检查之前。
    const spawnPreflight = await waitForAllocation(
      admissionSignal,
      buildZCodeAgentSpawnPreflight(effectiveCommand, params.workspacePath, this.spawnFallbackCwd),
    );
    assertAdmission();
    // env resolve 本身是异步的，恢复屏障可能在这段时间重新关闭；必须在 spawn 前
    // 再等待并复查代际，不能只依赖第一次 admission。
    await waitForAllocation(
      admissionSignal,
      this.waitForSpawnAdmission?.({ ...params, workspaceKey, signal: admissionSignal }),
    );
    assertAdmission();
    // app 以本地开发方式启动时，让 agent 子进程也带上 ZCODE_RUNTIME_ENV=development；
    // 不再传 NODE_ENV，避免用户 shell/runtime 变量影响 ZCode 运行模式或泄漏到 Bash 工具。
    const runtimeEnv = resolveZCodeRuntimeEnv(process.env);
    logger.info(undefined, "ZCode agent spawn preflight", {
      workspaceKey,
      spawnPreflight,
    });
    const spawnRequestedAt = Date.now();
    const childEnv = {
      ...sanitizeZCodeRuntimeEnv(process.env),
      [ZCODE_RUNTIME_ENV_KEY]: runtimeEnv,
      ...spawnEnv,
      ...effectiveCommand.env,
      // 生成文件根目录由执行端 Host 唯一决定，保证 Agent 写入与 Host 读取授权一致。
      [GEN_UI_OUTPUT_ROOT_ENV]: join(getAppConfigDir(), GEN_UI_OUTPUT_DIRECTORY),
      // Host 与 CLI 共享同一个工作区 context-v2.sqlite 根目录，避免双端各自建库重复索引。
      [ZCODE_CONTEXT_INDEX_ROOT_ENV]: resolveSharedContextIndexRootDir({
        dataBaseDir: getDataBaseDir(),
        env: process.env,
      }),
      // 身份/隔离语义使用 workspaceIdentity；cwd 继续使用 workspacePath。
      ...buildAgentWorkspaceIdentityEnv(params.workspaceIdentity),
      ...buildE2EAgentCoverageEnv(),
    };
    assertAdmission();
    const windowsRuntime =
      process.platform === "win32"
        ? await spawnWindowsRuntimeHost({
            command: effectiveCommand.command,
            args: spawnPreflight.args,
            cwd: spawnPreflight.cwd,
            env: childEnv,
            signal: admissionSignal,
          })
        : undefined;
    const child =
      windowsRuntime?.child ??
      spawn(effectiveCommand.command, spawnPreflight.args, {
        cwd: spawnPreflight.cwd,
        detached: shouldSpawnInDetachedProcessGroup(),
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    let runtimePid = windowsRuntime ? undefined : child.pid;
    const startedAt = Date.now();
    const stderrTail = createAgentStderrTail();
    const transport = new ZCodeStdioTransport(child, {
      windowsRuntime,
      onStderrLine: (line) => {
        const nativeMarker = "[windows-runtime-host:exit] ";
        if (windowsRuntime && line.startsWith(nativeMarker) && line.length <= 1024) {
          try {
            const value: unknown = JSON.parse(line.slice(nativeMarker.length));
            if (value && typeof value === "object" && !Array.isArray(value)) {
              const fields = value as Record<string, unknown>;
              const numeric = ["hostPid", "helperPid", "runtimePid", "win32Error"];
              const boolean = ["running", "rootExited", "forced", "jobEmpty"];
              if (
                numeric.every(
                  (key) =>
                    typeof fields[key] === "number" &&
                    Number.isInteger(fields[key]) &&
                    fields[key] >= 0 &&
                    fields[key] <= 0xffffffff,
                ) &&
                boolean.every((key) => typeof fields[key] === "boolean") &&
                [
                  "none",
                  "control_lost",
                  "parent_exited",
                  "root_exited",
                  "start_cancelled",
                  "start_timeout",
                  "close_grace_elapsed",
                ].includes(fields.reason as string) &&
                [
                  "none",
                  "arguments",
                  "parent_handle",
                  "control_pipe",
                  "control_owner",
                  "create_job",
                  "configure_job",
                  "stdio_handles",
                  "handle_list",
                  "inherit_list",
                  "job_attribute",
                  "create_cli",
                  "verify_job",
                  "resume_cli",
                  "root_exit_status",
                  "terminate_job",
                  "query_job",
                  "control_write",
                  "control_peek",
                  "control_read",
                  "control_frame",
                  "open_previous_job",
                  "previous_job_membership",
                ].includes(fields.stage as string)
              ) {
                // 原因：helper 与 CLI 共用 stderr，不能透传 JSON 正文；身份只取创建时的 runtime，避开迟到事件与未初始化的代际字段。
                logger.info(undefined, "Windows runtime host native exit", {
                  hostPid: process.pid,
                  helperPid: child.pid,
                  runtimePid: windowsRuntime.runtimePid,
                  nativeHostPid: fields.hostPid,
                  nativeHelperPid: fields.helperPid,
                  nativeRuntimePid: fields.runtimePid,
                  reason: fields.reason,
                  stage: fields.stage,
                  win32Error: fields.win32Error,
                  running: fields.running,
                  rootExited: fields.rootExited,
                  forced: fields.forced,
                  jobEmpty: fields.jobEmpty,
                });
              }
            }
          } catch {
            // 诊断解析或日志失败不得中断原 stderr/tail 路径。
          }
        }
        const diagnostic = parseZCodeProcessDiagnostic(line);
        if (diagnostic && typeof runtimePid === "number") {
          // 根因：只保存 exit tail 会漏掉存活 runtime 的异常；此旁路不依赖 debug 开关。
          // 身份绑定创建时的 child，不能查当前 workspace，避免重启后的迟到事件串进程。
          this.reportProcessLifecycle((reporter) =>
            reporter.onException?.({
              pid: runtimePid!,
              provider: ZCODE_AGENT_PROVIDER,
              ...(this.lane ? { lane: this.lane } : {}),
              workspacePath: params.workspacePath,
              runtimeGeneration,
              runtimeInstanceId,
              diagnostic: {
                ...diagnostic,
                // 与 Main 共用脱敏规则，先遮盖裸密钥和凭据，再按 IPC schema 限长。
                // 自行替换 Authorization 的认证方案会让下游无法识别剩余凭据。
                name: redactAgentDiagnosticSecrets(diagnostic.name).slice(
                  0,
                  ZCODE_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS,
                ),
                message: redactAgentDiagnosticSecrets(diagnostic.message).slice(
                  0,
                  ZCODE_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS,
                ),
                ...(diagnostic.stack !== undefined
                  ? {
                      stack: redactAgentDiagnosticSecrets(diagnostic.stack).slice(
                        0,
                        ZCODE_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS,
                      ),
                    }
                  : {}),
              },
            }),
          );
          return;
        }
        stderrTail.append(line);
        logger.debug(undefined, line);
      },
      ownedProcessStartedAtMs: spawnRequestedAt,
      // POSIX 下 child 由本 manager 以 detached=true 启动，pid 同时就是 Host
      // 拥有的独立 PGID；异常 root exit 后 cleanup 仍可按组回收同组后代。
      ...(process.platform !== "win32" && runtimePid ? { ownedProcessGroupId: runtimePid } : {}),
    });
    const client = new ZCodeProtocolClient(transport, {
      requireStorageStartup: effectiveCommand.supportsStorageStartup,
      requestTimeoutMs: this.requestTimeoutMs,
    });
    // Provider Registry 由新 Worker 从所属 Environment 的 Config 重建，不再由 UI 重新下发。
    const runtimeGeneration = (this.runtimeGenerationByWorkspaceKey.get(workspaceKey) ?? 0) + 1;
    this.runtimeGenerationByWorkspaceKey.set(workspaceKey, runtimeGeneration);
    // PID 会复用，Windows 的真实 PID 还会晚于登记到达。实例 UUID 从创建到退出不变。
    const runtimeInstanceId = `agent-${randomUUID()}`;
    const runtimeIdentity: ZCodeAgentRuntimeIdentity = {
      generation: runtimeGeneration,
      identity: runtimeInstanceId,
      ...(typeof runtimePid === "number" ? { processId: runtimePid } : {}),
      ...(this.lane ? { lane: this.lane } : {}),
      workspaceKey,
    };
    const exitDiagnostics = Promise.withResolvers<void>();
    const managed: ManagedZCodeAgentProcess = {
      child,
      runtimePid,
      client,
      exited: false,
      exitDiagnosticsCompleted: exitDiagnostics.promise,
      readyReported: false,
      runtimeIdentity,
      runtimeInstanceId,
      spawned: false,
      startedAt,
      workspace: {
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      },
    };
    start.managed = managed;
    clearTimeout(allocationTimer);
    this.ownedProcesses.add(managed);
    const publishStorage = () => {
      if (!managed.spawned || !this.isCurrent(managed)) return;
      if (client.storageStartup.isWaiting) this.clearIdleTimer(managed);
      else if (!client.hasPendingOperations) this.scheduleIdleReclaim(workspaceKey, managed);
      for (const binding of this.bindings.values()) {
        const identity = binding.runtimeIdentity;
        if (binding.unavailable || identity?.identity !== runtimeInstanceId) continue;
        this.publishEvent(this.storageStartupEmitter, {
          workspaceKey: identity.workspaceKey,
          snapshot: {
            generation: identity.generation,
            state: client.storageStartup.snapshot ?? null,
          },
        });
      }
    };
    client.storageStartup.onDidChange(publishStorage);
    if (this.idleTimeoutMs) {
      client.onPendingRequestsDrained(() => this.scheduleIdleReclaim(workspaceKey, managed));
    }
    const onSpawn = () => {
      // 只有真实 spawn / Job started 能把本代从监管集合提升为可复用实例。
      assertAdmission();
      managed.spawned = true;
      this.processesByWorkspaceKey.set(workspaceKey, managed);
      if (typeof runtimePid === "number") {
        this.reportProcessLifecycle((reporter) =>
          reporter.onSpawn({
            pid: runtimePid!,
            provider: ZCODE_AGENT_PROVIDER,
            ...(this.lane ? { lane: this.lane } : {}),
            workspacePath: params.workspacePath,
            command: effectiveCommand.command,
            args: effectiveCommand.args ?? [],
            startedAt,
            runtimeGeneration,
            runtimeInstanceId,
          }),
        );
      }
      for (const binding of this.bindings.values()) {
        if (binding.processKey === workspaceKey) this.publishAvailable(managed, binding);
      }
      publishStorage();
      logger.info(undefined, "ZCode agent process started", {
        workspaceKey,
        command: effectiveCommand.command,
        cwd: spawnPreflight.cwd,
        pid: runtimePid,
        runtimeHostPid: windowsRuntime?.child.pid,
        durationMs: Date.now() - startStartedAt,
      });
    };
    // POSIX 的 spawn() 返回对象不代表命令已启动；ENOENT 只发 error，不一定有 exit。
    const posixSpawn = windowsRuntime ? undefined : Promise.withResolvers<void>();
    if (posixSpawn) child.once("spawn", () => posixSpawn.resolve());
    child.once("error", (error) => {
      posixSpawn?.reject(error);
      logger.error(
        undefined,
        `ZCode agent process error${this.processLifecycleReporter?.onError ? ` ${ZCODE_AGENT_LIFECYCLE_LOG_MARKER}` : ""}`,
        {
          workspaceKey,
          pid: runtimePid,
          runtimeHostPid: windowsRuntime?.child.pid,
          runtimeIdentity: runtimeIdentity.identity,
          errorName: error.name,
          errorMessage: error.message,
          errorStack: error.stack,
          spawnPreflight,
        },
      );
      const errno = error as NodeJS.ErrnoException;
      this.reportProcessLifecycle((reporter) =>
        reporter.onError?.({
          pid: typeof runtimePid === "number" ? runtimePid : null,
          provider: ZCODE_AGENT_PROVIDER,
          ...(this.lane ? { lane: this.lane } : {}),
          workspacePath: params.workspacePath,
          command: effectiveCommand.command,
          args: effectiveCommand.args ?? [],
          errorName: error.name || "Error",
          ...(typeof errno.code === "string" ? { errorCode: errno.code } : {}),
          errorMessage: error.message,
          ...(error.stack ? { errorStack: error.stack } : {}),
          runtimeGeneration,
          runtimeInstanceId,
          occurredAt: Date.now(),
        }),
      );
      if (child.pid == null) exitDiagnostics.resolve();
    });
    // Windows helper 可能在取消之后才交给 manager。只记录原因，不提前把它标成已接管清理。
    const startupFailureReason: AgentProcessCleanupReason = admissionSignal.aborted
      ? (this.disposed ? "manager-dispose" : "workspace-dispose")
      : "protocol-close";
    const retireDisconnected = () => {
      // 未发布的子进程也可能先关闭。只允许原受管实例发起一次收尾；迟到事件不能再开重试。
      if (!this.ownedProcesses.has(managed) || managed.firstCleanupReason) return;
      // 根进程退出和协议关闭可以任意先到；先撤销本代可用性，树与诊断仍由同一屏障接管。
      void this.cleanupManagedProcessWithRetry(
        managed, startupFailureReason, startupFailureReason, "protocol close",
      ).catch(() => undefined); // 最终失败已由清理入口记录，归属保留供主动重试。
    };
    const onExit = async (code: number | null, signal: NodeJS.Signals | null) => {
      if (managed.exited) return;
      try {
        managed.exited = true;
        if (!managed.spawned) posixSpawn?.reject(new Error("ZCode agent exited during startup."));
        retireDisconnected();
        const endedAt = Date.now();
        const terminationKind = managed.terminationIntent?.kind ?? "unexpected";
        // 协议解析/stream 故障会先触发 protocol-close，再由 Host 用 SIGTERM
        // 回收仍存活的进程。若只透传主动 termination intent，desktop 只能看到最终信号，
        // 无法区分协议故障与受控退出；保留首次 cleanup 原因作为结构化根因。
        const terminationReason = managed.terminationIntent?.reason ?? managed.firstCleanupReason;
        // 协议已立即失效，但 exit 先于 stderr EOF；保留旧 runtime 闭包身份收齐最后诊断。
        await transport.waitForStderrDrain();
        const stderr = stderrTail.snapshot();
        const exitContext = {
          workspaceKey,
          pid: runtimePid,
          runtimeHostPid: windowsRuntime?.child.pid,
          runtimeIdentity: runtimeIdentity.identity,
          code,
          signal,
          terminationKind,
          terminationReason,
        };
        // 之前日志只有新的 "process started"，缺少旧 pid 的退出轨迹。
        // agent native crash 后 UI 只会看到 protocol close/Session is not active，无法判断是崩溃还是主动重启。
        logger.info(undefined, "ZCode agent process exited", exitContext);
        if (terminationKind === "unexpected") {
          // Agent 顶层异常只写 stderr 并以非零 code 退出；stderr 过去仅走开发态
          // debug，生产日志只剩 code=1，无法还原异常。不能只按非零 code 判断：signal crash
          // 和长期运行的 Agent 自行 exit 0 同样是非预期退出。
          // 已有独立生命周期事件，显式标记包装日志，避免 Electron 将其再计为 JS 异常。
          logger.error(
            undefined,
            `ZCode agent process exited unexpectedly${this.processLifecycleReporter ? ` ${ZCODE_AGENT_LIFECYCLE_LOG_MARKER}` : ""}`,
            {
              ...exitContext,
              stderr,
            },
          );
        }
        if (terminationKind === "unexpected" && !this.lane) {
          this.reportRuntimeExited(managed, { code, signal, endedAt });
        }
        if (typeof runtimePid === "number") {
          this.reportProcessLifecycle((reporter) =>
            reporter.onExit({
              pid: runtimePid!,
              provider: ZCODE_AGENT_PROVIDER,
              ...(this.lane ? { lane: this.lane } : {}),
              workspacePath: params.workspacePath,
              exitCode: code,
              signal,
              endedAt,
              terminationKind,
              runtimeReady: managed.readyAt != null,
              ...(terminationReason ? { terminationReason } : {}),
              runtimeGeneration,
              runtimeInstanceId,
              uptimeMs: Math.max(0, endedAt - startedAt),
              stderrLineCount: stderr.lineCount,
              ...(terminationKind === "unexpected" && stderr.tail.length > 0
                ? { stderrTail: stderr.tail }
                : {}),
            }),
          );
        }
      } finally {
        exitDiagnostics.resolve();
      }
    };
    if (windowsRuntime) windowsRuntime.onRootExit(onExit);
    else child.once("exit", onExit);
    client.onRequestTimeout((event) => {
      if (this.processesByWorkspaceKey.get(workspaceKey) !== managed) {
        return;
      }
      // 超时不代表 CLI 停止执行，也不证明其他会话已排空；只结算当前等待。
      // 禁止为一条慢 RPC 回收共享 Worker 或自动重发可能已经生效的命令。
      logger.warn(undefined, "ZCode agent request timed out; retaining worker", {
        workspaceKey,
        method: event.method,
        requestId: event.requestId,
        timeoutMs: event.timeoutMs,
        pid: runtimePid,
      });
    });
    client.onClose(() => {
      const wasActiveClient = this.processesByWorkspaceKey.get(workspaceKey) === managed;
      logger.info(undefined, "ZCode agent protocol client closed", {
        workspaceKey,
        pid: runtimePid,
        runtimeIdentity: runtimeIdentity.identity,
        wasActiveClient,
      });
      retireDisconnected();
    });
    try {
      if (windowsRuntime) {
        // helper 创建期间也可能收到 dispose。已接管的 Job 必须进入统一清理，不能直接丢弃。
        assertAdmission();
        runtimePid = await windowsRuntime.ready();
        managed.runtimePid = runtimePid;
        runtimeIdentity.processId = runtimePid;
        assertAdmission();
        await windowsRuntime.start();
      } else {
        await waitForAllocation(admissionSignal, posixSpawn!.promise);
      }
      // ready 与 started 之间同样能发生撤销或 root 退出，最后一次 await 后再核对原实例。
      assertAdmission();
      // 后代继承 stdio 会让 child.close 晚于根退出，采集订阅应在原实例封写时同步摘除。
      if (typeof runtimePid === "number") {
        managed.unregisterNetworkCapture = localRuntimeNetworkCapture.register(client, runtimePid);
      }
      onSpawn();
      assertAdmission();
      return managed;
    } catch (error) {
      if (this.ownedProcesses.has(managed)) {
        try {
          // 退出回调可能已完成一轮有界清理。启动失败只加入原屏障，不另起一轮延长预算。
          const closing = this.closing.get(workspaceKey);
          if (closing) await closing;
          else if (!managed.firstCleanupReason) {
            await this.cleanupManagedProcessWithRetry(
              managed, startupFailureReason, startupFailureReason, "startup failure",
            );
          } else {
            throw new Error(STARTUP_CLEANUP_INCOMPLETE_MESSAGE);
          }
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "ZCode agent startup and cleanup failed.");
        }
      }
      throw error;
    }
  }

  async getRuntimeIdentity(params: RuntimeWorkspace): Promise<ZCodeAgentRuntimeIdentity> {
    const identity = this.bindings.get(resolveWorkspaceKey(params))?.runtimeIdentity;
    // 身份查询既不启动进程，也不返回尚未确认 spawn / 已经封写的半实例。
    if (!identity || !this.getExistingClient(params)) {
      throw new Error("ZCode agent runtime identity is unavailable.");
    }
    return { ...identity };
  }

  async canStart(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<{ available: boolean; workspaceKey: string; reason?: string }> {
    const workspaceKey = resolveWorkspaceKey(params);
    try {
      const command = await this.commandResolver({
        ...params,
        ...(this.presentationSurface ? { presentationSurface: this.presentationSurface } : {}),
        workspaceKey,
      });
      return command
        ? { available: true, workspaceKey }
        : {
            available: false,
            workspaceKey,
            reason: "ZCODE_AGENT_SERVER_COMMAND is not configured",
          };
    } catch (error) {
      return {
        available: false,
        workspaceKey,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async disposeWorkspace(params: RuntimeWorkspace): Promise<void> {
    // 这里只接受显式物理进程重建。普通观察者摘除和草稿释放不能取消共享启动。
    this.assertWorkspaceRoute(params);
    const processKey = this.processKey(params);
    const deadlineAtMs = Date.now() + CLEANUP_BUDGET_MS;
    this.activityRevision += 1;
    this.cancelBinding(resolveWorkspaceKey(params));
    for (const [key, binding] of this.bindings) {
      if (binding.processKey === processKey) this.cancelBinding(key);
    }
    const start = this.startingByWorkspaceKey.get(processKey);
    const managed = this.processesByWorkspaceKey.get(processKey) ??
      [...this.ownedProcesses].find((item) => item.runtimeIdentity.workspaceKey === processKey);
    const closing = managed
      ? this.cleanupManagedProcessWithRetry(
          managed, "workspace-dispose", "workspace-dispose-retry", "workspace dispose", deadlineAtMs,
        )
      : this.closing.get(processKey);
    start?.controller.abort(new Error(START_CANCELLED_MESSAGE));
    this.releaseUnusedBindings(processKey);
    const [cleanup, startup] = await Promise.allSettled([
      closing,
      start && waitForCleanup(Promise.allSettled([start.promise]), deadlineAtMs),
    ]);
    if (cleanup.status === "rejected") throw cleanup.reason;
    if (startup.status === "rejected") throw startup.reason;
    // 迟到的 helper 由原 start 接管，不能在 await 之后按 key 猜测仍受管的是哪一代。
    if (start?.managed && this.ownedProcesses.has(start.managed)) {
      const result = startup.value?.[0];
      if (result?.status === "rejected") throw result.reason;
      throw new Error(STARTUP_CLEANUP_INCOMPLETE_MESSAGE);
    }
  }

  disposeAll(): void {
    void this.disposeAllAndWait().catch((error) => {
      logger.error(undefined, "ZCode agent shutdown did not complete", { error });
    });
  }

  disposeAllAndWait(): Promise<void> {
    if (this.disposeAllInFlight) return this.disposeAllInFlight;
    this.disposed = true;
    this.storageStartupEmitter.dispose();
    for (const key of this.bindingFlights.keys()) this.cancelBinding(key);
    // 先登记退出屏障，unavailable 的同步观察者可安全复用同一次关闭。
    const gate = Promise.withResolvers<void>();
    this.disposeAllInFlight = gate.promise;
    void this.shutdownWorkers().then(gate.resolve, gate.reject);
    return gate.promise;
  }

  private async shutdownWorkers(): Promise<void> {
    try {
      const deadlineAtMs = Date.now() + CLEANUP_BUDGET_MS;
      const starts = [...this.startingByWorkspaceKey.values()];
      const cleanups = [...this.ownedProcesses].map((managed) =>
        this.cleanupManagedProcessForShutdown(managed),
      );
      for (const { controller } of starts) {
        controller.abort(new Error(MANAGER_DISPOSED_MESSAGE));
      }
      // 取消启动本身是预期结果，但仍须等待尚未登记的 helper 被接管并清理。
      // 单棵树失败不能提前解除其他 Worker 的退出屏障。
      const [startup, ...results] = await Promise.allSettled([
        waitForCleanup(Promise.allSettled(starts.map(({ promise }) => promise)), deadlineAtMs),
        ...cleanups,
      ]);
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (startup.status === "rejected") errors.push(startup.reason);
      else startup.value.forEach((result, index) => {
        const managed = starts[index]?.managed;
        if (managed && this.ownedProcesses.has(managed) && result.status === "rejected") {
          errors.push(result.reason);
        }
      });
      if (this.ownedProcesses.size || errors.length) {
        throw new AggregateError(errors, "ZCode agent shutdown left unconfirmed worker cleanup.");
      }
      this.bindings.clear();
      this.runtimeGenerationByWorkspaceKey.clear();
      this.publishedGenerationByWorkspaceKey.clear();
      this.runtimeLifecycleEmitter.dispose();
      this.runtimeRestartedEmitter.dispose();
      this.runtimeExitedEmitter.dispose();
    } finally {
      this.disposeAllInFlight = undefined;
    }
  }
}
