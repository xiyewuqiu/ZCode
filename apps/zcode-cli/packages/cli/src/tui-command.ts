import type { ToolSearchMode } from "@zcode/contracts";
import { disposeContextEngines } from "@zcode/core";
import type { RunContext, GlobalOptions } from "@zcode/shared-types";
import { resolveZCodeRuntimeEnv, type DynamicWorkflowMode } from "@zcode/shared";
import { prepareCliWorkspace } from "./env.js";
import { createNodeClipboardImageReader } from "./clipboard-image.js";
import { createNodeClipboardTextWriter } from "./clipboard-text.js";
import { listSlashCommandSuggestions } from "./command-center.js";
import { registerCliShutdownHandlers } from "./shutdown.js";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import { createCliPromptEnhancerService } from "./prompt-enhancer-service.js";
import { listWorkspaceCommands } from "./commands/index.js";
import { loadInitialTuiSessionMetadata } from "./tui-command-data.js";
import { createTuiSubmitPrompt } from "./tui-prompt-handler.js";
import { loadTuiRuntime } from "./tui-runtime-loader.js";
import { resolveTuiStartupLocale } from "./tui-startup-locale.js";
import { createWorkspacePathSuggestionProvider } from "./tui-workspace-paths.js";
import { resolveWorkspaceGitBranch } from "./tui-workspace-git.js";
import { createCliModeState, currentCliMode } from "./tui-command-state.js";
import type { CliPermissionMode, CliResumeRequest, RunDependencies } from "./cli-types.js";
import { DEFAULT_CLI_WORKFLOW_MODE } from "./workflow-mode.js";

export const runTuiCommand = async (
  ctx: RunContext,
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
  mode?: CliPermissionMode,
  resumeRequest?: CliResumeRequest,
  toolDisallowlist?: readonly string[],
  forceMcs = false,
  toolsearchMode: ToolSearchMode = "off",
  workflowMode: DynamicWorkflowMode = DEFAULT_CLI_WORKFLOW_MODE,
  totalTokensReminder = false,
  agentAlwaysBackground = true,
): Promise<number> => {
  try {
    const modeState = createCliModeState(mode);
    const workspace = prepareCliWorkspace(deps);
    const { workingDirectory: workspaceDirectory, env, contextIndexRoot } = workspace;
    const runTui = deps.runTui ?? (await loadTuiRuntime()).runTui;
    const developerMode = resolveZCodeRuntimeEnv(env) === "development";
    const startupLocale = resolveTuiStartupLocale({
      deps,
      options,
      workingDirectory: workspaceDirectory,
    });
    const promptHandler = createTuiSubmitPrompt(
      deps,
      modeState,
      version,
      resumeRequest,
      options.locale,
      options.detectedLocale,
      startupLocale,
      toolDisallowlist,
      forceMcs,
      toolsearchMode,
      options.browserUse,
      options.browserExecutable,
      workflowMode,
      totalTokensReminder,
      agentAlwaysBackground,
      options.browserState,
      workspace,
    );
    // OpenTUI 收到退出信号也会卸载并返回；信号与 finally 必须共用关闭操作，
    // 否则第二次释放会扫到第一轮退出后新借出的引擎。先停本 TUI 的模型，不动注入服务的其他请求。
    const lifetime = new AbortController();
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => (cleanupPromise ??= (async () => {
      lifetime.abort();
      try {
        await promptHandler.close?.();
      } finally {
        await disposeContextEngines();
      }
    })());
    const unregisterShutdownHandlers = registerCliShutdownHandlers({
      cleanup,
      cleanupTimeoutMs: deps.shutdownCleanupTimeoutMs,
      exitProcess: deps.exitProcess,
      process: deps.shutdownProcess,
    });
    // 每次 TUI 启动只创建一个共享服务访问器：ContextEngine 复用 core 的 workspace 注册表，
    // Prompt Enhancer 优先用共享注入，缺省用 App.generateWorkspaceText 的 CLI 薄适配。
    try {
      const createCliServices =
        deps.createCliServices ?? (await loadBootstrapModule()).createCliServices;
      const promptEnhancerService =
        deps.promptEnhancerService ??
        createCliPromptEnhancerService({
          contextIndexRoot,
          generateText: async (input) => {
            const enhancePrompt = promptHandler.enhancePrompt;
            if (!enhancePrompt) throw new Error("Prompt enhancement is unavailable.");
            return await enhancePrompt({
              ...input,
              abortSignal: AbortSignal.any([input.abortSignal, lifetime.signal]),
            });
          },
        });
      const cliServices = createCliServices({
        workspacePath: workspaceDirectory,
        contextIndexRoot,
        ...(deps.logger ? { logger: deps.logger } : {}),
        promptEnhancerService,
      });
      return await runTui({
        loadStartupOptions: async () => {
          // 首帧后先恢复所选会话，再读它的模型等元数据；恢复错误不能被元数据的可选降级吞掉。
          const initialResult = await promptHandler.restoreInitialSession?.();
          const [metadata, customCommands, workspaceGitBranch] = await Promise.all([
            loadInitialTuiSessionMetadata(promptHandler),
            listWorkspaceCommands(deps).catch(() => undefined),
            (deps.resolveWorkspaceGitBranch ?? resolveWorkspaceGitBranch)({
              workspaceDirectory,
            }).catch(() => undefined),
          ]);
          return {
            ...(initialResult ? { initialResult } : {}),
            initialMode: currentCliMode(modeState),
            initialModel: metadata.model,
            initialThoughtLevel: metadata.thoughtLevel,
            loginRequired: metadata.loginRequired,
            locale: metadata.locale ?? startupLocale,
            theme: metadata.theme ?? "auto",
            modelOptions: metadata.modelOptions,
            effortOptions: metadata.effortOptions,
            slashCommands: listSlashCommandSuggestions(customCommands, { workflowMode }),
            workspaceGitBranch,
          };
        },
        locale: startupLocale,
        developerMode,
        version,
        workspaceDirectory,
        noColor: options.noColor,
        readClipboardImage: deps.readClipboardImage ?? createNodeClipboardImageReader(),
        listModelOptions: promptHandler.listModelOptions,
        listWorkspacePathSuggestions: createWorkspacePathSuggestionProvider({
          workspaceDirectory,
        }),
        listMcpServers: promptHandler.listMcpServers,
        readSubagents: promptHandler.readSubagents,
        readSubagentTranscript: promptHandler.readSubagentTranscript,
        listWorkflowRuns: promptHandler.listWorkflowRuns,
        replayWorkflowRuns: promptHandler.replayWorkflowRuns,
        getMainSessionId: promptHandler.getMainSessionId,
        registerPermissionRequester: promptHandler.registerPermissionRequester,
        writeClipboardText:
          deps.writeClipboardText ?? createNodeClipboardTextWriter({ stdout: ctx.stdout }),
        stderr: ctx.stderr,
        stdin: ctx.stdin,
        stdout: ctx.stdout,
        recallPreviousInput: promptHandler.recallPreviousInput,
        sendInput: promptHandler.sendInput,
        services: {
          ...(cliServices.promptEnhancerService
            ? { promptEnhancerService: cliServices.promptEnhancerService }
            : {}),
          // 旧宿主只有 getStatus / refresh，两者都可能启动建库；缺只读入口时不向底栏发布此能力。
          ...(typeof cliServices.contextService?.listIndexStatuses === "function"
            ? { contextService: cliServices.contextService }
            : {}),
        },
        setMode: promptHandler.setMode,
        submitPrompt: promptHandler,
        subscribeSessionEvents: promptHandler.subscribeSessionEvents,
      });
    } finally {
      unregisterShutdownHandlers();
      await cleanup();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`Error: ${message}\n`);
    if (options.verbose && error instanceof Error && error.stack) {
      ctx.stderr.write(`${error.stack}\n`);
    }
    return 1;
  }
};
