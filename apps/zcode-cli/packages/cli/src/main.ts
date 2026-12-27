import { ZCODE_PLUGIN_ID_ENV_KEY } from "@zcode/shared/mcp";
import { interceptTuiStderr, isTuiInvocation } from "./tui-stderr.js";
import { interceptKnownRuntimeWarnings } from "./runtime-warnings.js";
import { installStderrConsoleBoundary } from "./protocol-console.js";
import { setCliProcessTitle, setPluginHostProcessTitle } from "./process-name.js";
import {
  applyCliRuntimeEnvSanitization,
  mintStandaloneCuaCredentialsIfEligible,
  requiresTerminalService,
  terminalServiceEnvironment,
} from "./env.js";
import { ensureSeaRuntimeTools } from "./sea-runtime-tools.js";
import { prepareSeaKeyring } from "./sea-keyring-runtime.js";
import { isPluginHostInvocation, runPluginHostCommand } from "./plugin-host-command.js";
import { scheduleCliExitWatchdog } from "./shutdown.js";
import { installCliProcessErrorBoundary } from "./process-errors.js";
import { installProtocolStderrBoundary } from "./protocol-stderr.js";
import { createProtocolProcessLifecycle } from "./protocol-lifecycle.js";
import { isProtocolServerInvocation, parseCliInvocation, terminalInvocationError } from "./arguments.js";

void main();

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // 存储模式也可运行在 Host Worker 中，不能修改整个 Host 的进程名称。
  if (!argv.includes("--prepare-storage")) {
    // 插件宿主复用 CLI 入口；统一改名会把 MCP 进程误标成 Agent，须在加载插件前按角色命名。
    if (isPluginHostInvocation(argv)) {
      setPluginHostProcessTitle(process.env[ZCODE_PLUGIN_ID_ENV_KEY]);
    } else {
      setCliProcessTitle();
    }
  }
  // 真实 zcode CLI 进程里仍可能有少量路径直接读取 process.env。
  // 入口先清洗用户 shell 注入的 NODE_ENV、代理和证书变量；网络变量只封存给后续 Bash/tool 子进程恢复。
  const terminalService = terminalServiceEnvironment(process.env);
  applyCliRuntimeEnvSanitization(process.env);
  const isProtocol = isProtocolServerInvocation(argv);
  let attached = false;
  let listSessions = false;
  let planRun = false;
  let helpInvocation = false;
  let invalidRoute = false;
  if (!isPluginHostInvocation(argv)) {
    try {
      const parsed = parseCliInvocation(argv);
      invalidRoute = terminalInvocationError(parsed) !== undefined;
      attached = !isProtocol && !invalidRoute && requiresTerminalService(parsed, terminalService);
      listSessions = parsed.values["list-sessions"] === true;
      planRun = parsed.planRun;
      // 修复原因（2026-12-27）：位置 `help` 和 `--help` 都必须在本地资源和 Provider 初始化前短路。
      helpInvocation = parsed.helpInvocation;
    } catch {
      // 专用入口自行解析私有参数。全局参数错误仍由 run 格式化，但不能先启动本地执行环境。
      invalidRoute = !argv[0]?.startsWith("__") && argv[0] !== "hooks";
    }
  }
  const prepareLocal = !attached && !invalidRoute && !helpInvocation;
  // 非交互发现没有 prompt 或子命令，不能因此套用全屏 TUI 的 stderr 缓冲。
  const isTui = !listSessions && isTuiInvocation(argv);
  // --enhance 独占 stdout（流式输出增强结果）；依赖的普通 console 日志必须走 stderr。
  const isEnhance = argv.some((arg) => arg === "--enhance" || arg.startsWith("--enhance="));
  // 观察者不创建本地授权、模型环境或执行工具。服务的权限仅由该连接协商。
  if (prepareLocal) {
    mintStandaloneCuaCredentialsIfEligible({
      isProtocol,
      isPluginHost: isPluginHostInvocation(argv),
      platform: process.platform,
    });
  }
  if (isProtocol) installProtocolStderrBoundary(process.stderr);
  const lifecycle =
    isProtocol && !argv.includes("--prepare-storage")
      ? createProtocolProcessLifecycle()
      : undefined;
  // app-server/agent-server 的 stdout 是严格的 ZCode Protocol 帧通道，三方 SDK 的
  // console.debug 等普通输出不能直接写入 stdout。必须在加载 run/bootstrap 之前将
  // 进程级 console 统一引导到 stderr，否则任意依赖的一行普通日志都会触发传输层 JSON 解析崩溃。
  // TUI 同样独占 stdout；AI SDK 的首条提示使用 console.info，不能绕过 stderr 捕获。
  const restoreConsole =
    isProtocol || isTui || isEnhance || attached || planRun
      ? installStderrConsoleBoundary(process.stderr)
      : undefined;
  const runtimeWarnings = interceptKnownRuntimeWarnings(process.stderr);
  const tuiStderr = isTui ? interceptTuiStderr(process.stderr) : undefined;
  const stderr = tuiStderr?.passthrough ?? process.stderr;
  const disposeProcessErrorBoundary = isProtocol
    ? installCliProcessErrorBoundary({
        stderr,
        onFatal: (reason) => {
          if (lifecycle)
            lifecycle.requestShutdown(new Error("Uncaught process error", { cause: reason }));
          else process.exit(1);
        },
      })
    : undefined;

  try {
    if (prepareLocal && !argv.includes("--prepare-storage"))
      Object.assign(process.env, await ensureSeaRuntimeTools());
    lifecycle?.signal.throwIfAborted();
    const context = {
      argv,
      stderr,
      stdin: process.stdin,
      stdout: process.stdout,
    };
    // plugin-host 只承载插件；先导入 run 会求值 Agent、工具注册表和工作流模块，
    // 即使最终没有创建 AgentRuntime，也会让每个 MCP 子进程持有整套业务依赖。
    if (isPluginHostInvocation(argv)) {
      process.exitCode = await runPluginHostCommand(context, argv.slice(1));
      return;
    }
    if (prepareLocal && !argv.includes("--prepare-storage")) {
      // 在加载凭据适配器前准备 SEA 的原生依赖；插件宿主和普通 Node 不需要这份缓存。
      await prepareSeaKeyring();
      const { prepareCliProviderRuntimeEnv } = await import("./provider-runtime-env.js");
      Object.assign(
        process.env,
        await prepareCliProviderRuntimeEnv({
          argv,
          env: process.env,
        }),
      );
    }
    lifecycle?.signal.throwIfAborted();
    const { run } = await import("./run.js");
    lifecycle?.signal.throwIfAborted();
    const exitCode = await run(context, {
      // 不能在 Provider 环境准备后再次发现服务，也不能把已捕获的 bearer 交给独立执行链。
      terminalService: attached ? terminalService : terminalServiceEnvironment({}),
      protocolLifecycle: lifecycle,
      protocolInput: lifecycle?.input,
    });

    process.exitCode = exitCode;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${message}\n`);
    process.exitCode = 1;
  } finally {
    await waitForPendingWarnings();
    // 生命周期和 stderr guard 一直保留到实际退出，迟到的错误不能恢复递归写坏流。
    if (lifecycle) {
      await lifecycle.complete(normalizeProcessExitCode(process.exitCode));
    } else {
      if (tuiStderr) {
        tuiStderr.restore();
      }
      runtimeWarnings.restore();
      disposeProcessErrorBoundary?.();
      // plugin-host 的 main() 在 MCP server.connect() 完成后会返回，但此时
      // stdio handle 正是服务的存活条件。一次性 CLI watchdog 不能把它误判为泄漏并强退。
      const exitCode = normalizeProcessExitCode(process.exitCode);
      if (!isPluginHostInvocation(argv) || exitCode !== 0) {
        scheduleCliExitWatchdog({ exitCode });
      }
      restoreConsole?.();
    }
  }
}

function normalizeProcessExitCode(exitCode: string | number | null | undefined): number {
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) return exitCode;
  if (typeof exitCode === "string") {
    const parsed = Number(exitCode);
    if (Number.isInteger(parsed)) return parsed;
  }
  return 0;
}

function waitForPendingWarnings(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
