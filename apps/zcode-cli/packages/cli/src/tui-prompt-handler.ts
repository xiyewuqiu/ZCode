import type { ToolSearchMode } from "@zcode/contracts";
import { getDefaultConfigPath, updateUiLocaleInFileConfig } from "@zcode/adapters/config";
import type { SessionEvent } from "@zcode/contracts";
import type { ZCodeAppOptions } from "@zcode/bootstrap";
import { DEFAULT_LOCALE, type SupportedLocale } from "@zcode/i18n";
import type { TuiRequestPermission } from "@zcode/tui";
import type { GlobalOptions } from "@zcode/shared-types";
import type { DynamicWorkflowMode } from "@zcode/shared";
import { createCommandCenter, parseSlashCommand } from "./command-center.js";
import { resolveTuiModelSelection } from "./command-center/handlers/model.js";
import { normalizeCliModelOutput } from "./prompt-enhancer-service.js";
import type { CommandCenterApp } from "./command-center.js";
import { resolveDisplayLocale } from "./locale.js";
import { createCliHeadlessBrowserRuntime } from "./headless-browser.js";
// 复用防御式 runtime 读取：subscribeEvents 不在 app 的静态类型面上，
// 两处各写一份「怎么把它读出来」就会在方法改名时只修好一处。
import { readRuntimeEventSubscriber } from "./runtime-event-subscriber.js";
import { createTuiSessionEventRelay } from "./tui-session-event-relay.js";
import { attachTuiAppQueries, readTuiSessionMetadata } from "./tui-prompt-handler-queries.js";
import {
  createTuiProcessRuntimeState,
  prepareTuiAppRuntime,
} from "./tui-prompt-handler-runtime.js";
import { DEFAULT_CLI_CLEANUP_TIMEOUT_MS, runCliCleanupWithTimeout } from "./shutdown.js";
import {
  configureApiKeyForTui,
  loginBigmodelForTui,
  loginForTui,
  logoutForTui,
} from "./tui-auth.js";
import { listWorkspaceCommands, loadWorkspaceCommand } from "./commands/index.js";
import { listSessionsForTui, listSkillsForTui } from "./tui-command-data.js";
import {
  currentCliMode,
  readTuiMode,
  TUI_TITLE_GENERATION_CONFIG,
  type TuiPromptHandler,
} from "./tui-command-state.js";
import { createTuiModelAvailabilityChecker } from "./tui-login-state.js";
import { withTuiMetadata } from "./tui-submit-metadata.js";
import { DEFAULT_CLI_WORKFLOW_MODE, resolveWorkflowModeRuntimeConfig } from "./workflow-mode.js";
import type {
  CliModeState,
  CliPermissionMode,
  CliResumeRequest,
  CliRuntimeMode,
  ModeCapableApp,
  RunDependencies,
} from "./cli-types.js";

export function createTuiSubmitPrompt(
  deps: RunDependencies,
  modeState: CliModeState,
  version: string,
  resumeRequest: CliResumeRequest = { continueSession: false },
  uiLocale?: GlobalOptions["locale"],
  uiDetectedLocale?: GlobalOptions["detectedLocale"],
  startupLocale: SupportedLocale = DEFAULT_LOCALE,
  toolDisallowlist?: readonly string[],
  forceMcs = false,
  toolsearchMode: ToolSearchMode = "off",
  browserUse?: GlobalOptions["browserUse"],
  browserExecutable?: GlobalOptions["browserExecutable"],
  workflowMode: DynamicWorkflowMode = DEFAULT_CLI_WORKFLOW_MODE,
  totalTokensReminder = false,
  agentAlwaysBackground = true,
  browserState?: GlobalOptions["browserState"],
  startupWorkspace?: string | ReturnType<typeof createTuiProcessRuntimeState>["workspace"],
): TuiPromptHandler {
  let app: Awaited<ReturnType<NonNullable<RunDependencies["createZCodeApp"]>>> | undefined;
  let activeUiLocale = uiLocale;
  // 进程级句柄（telemetry / Provider Registry / endpoint 路由）跨 App 替换复用，见 runtime 文件。
  const processRuntime = createTuiProcessRuntimeState();
  if (typeof startupWorkspace === "object") processRuntime.workspace = startupWorkspace;
  let closeHandlerPromise: Promise<void> | undefined;
  let closed = false;
  const closePromises = new WeakMap<object, Promise<void>>();
  const browserRuntimes = new WeakMap<
    object,
    NonNullable<ReturnType<typeof createCliHeadlessBrowserRuntime>>
  >();
  // Bug 根因：审批入口原先只在单次 submitPrompt/sendInput 调用内有效，调用结束即恢复为空；
  // 通知驱动的回合和 CreateSession 建的后台会话在这之外询问，只能被 fail closed 拒绝。
  // 现在由 TUI 挂载时登记、卸载时注销，入口只有这一个 owner，不再按提交切换。
  let registeredRequestPermission: TuiRequestPermission | undefined;
  const cleanupTimeoutMs = Math.max(
    1,
    Math.trunc(deps.shutdownCleanupTimeoutMs ?? DEFAULT_CLI_CLEANUP_TIMEOUT_MS),
  );
  const permissionBroker: NonNullable<ZCodeAppOptions["permissionBroker"]> = {
    requestPermission: async (request, requestOptions) => {
      const requestPermission = registeredRequestPermission;
      if (!requestPermission) {
        return {
          decision: "deny",
          reason: `No interactive approval handler configured for ${request.toolName}`,
          resolvedAt: new Date(),
        };
      }

      return await requestPermission(request, requestOptions);
    },
  };

  const closeApp = async (targetApp = app): Promise<void> => {
    if (!targetApp) return;
    const closeKey = targetApp as object;
    let closePromise = closePromises.get(closeKey);
    if (!closePromise) {
      closePromise = (async () => {
        await runCliCleanupWithTimeout(async () => targetApp.close?.(), cleanupTimeoutMs);
        // App/session 关闭悬空或失败时仍需释放 CLI 自己启动的 Chromium。
        await runCliCleanupWithTimeout(
          async () => browserRuntimes.get(closeKey)?.close(),
          cleanupTimeoutMs,
        );
      })();
      closePromises.set(closeKey, closePromise);
    }
    await closePromise;
  };

  // ── 跨回合常驻的会话事件订阅──
  // per-turn 的 onEvent 在回合结束即死，收不到出回合事件（dwf 进度、后台通知驱动的回合）。
  // 交接期间 app 仍指向旧实例供失败回退和退出清理；新挂载的首个 sink 不得借它重新订阅。
  let switchingApp = false;
  const sessionEventRelay = createTuiSessionEventRelay({
    currentRuntime: () => switchingApp || closed ? undefined : app?.runtime,
    readSubscriber: readRuntimeEventSubscriber,
  });

  // 首次订阅、元数据读取和增强会并发懒启动；/new、/resume、/fork 也必须排在同一条
  // 切换链上。只串行化 App 的交接，不把回合、查询或模型调用排进这条链。
  let pendingApp: Promise<CommandCenterApp> | undefined;
  // 切换已入队就撤销旧 App 的发布权，不能等新工厂返回后才拦截旧模型或 fork 的结果。
  const ownsApp = (owner: CommandCenterApp) => !closed && !pendingApp && Object.is(app, owner);
  const replaceApp = (
    factory: () => Promise<Awaited<ReturnType<NonNullable<RunDependencies["createZCodeApp"]>>>>,
  ): Promise<CommandCenterApp> => {
    const replace = async (): Promise<CommandCenterApp> => {
      if (closed) throw new Error("TUI prompt handler is closed");
      const previousApp = app;
      switchingApp = true;
      try {
        sessionEventRelay.detach();
        const nextApp = await factory();
        // createApp 返回到本层之间仍有微任务窗口，close 不能漏掉这个尚未发布的实例。
        if (closed) {
          await closeApp(nextApp);
          throw new Error("TUI prompt handler is closed");
        }
        app = nextApp;
        modeState.current = readTuiMode(nextApp, currentCliMode(modeState));
      } finally {
        // 工厂失败恢复旧订阅；成功则先接新事件，不能等旧 App 慢关闭后才挂上。
        switchingApp = false;
        if (!closed) sessionEventRelay.reattach();
      }
      if (previousApp && previousApp !== app) await closeApp(previousApp);
      if (closed) throw new Error("TUI prompt handler is closed");
      return app as unknown as CommandCenterApp;
    };
    const pending = (pendingApp ?? Promise.resolve()).then(replace, replace).finally(() => {
      if (pendingApp === pending) pendingApp = undefined;
    });
    pendingApp = pending;
    return pending;
  };

  const createApp = async (request: CliResumeRequest) => {
    if (closed) throw new Error("TUI prompt handler is closed");
    const {
      appEnv,
      contextIndexRoot,
      configuredDefaultModelSelection,
      createAppFactory,
      providerRegistryRuntime,
      sessionId,
      workingDirectory,
    } = await prepareTuiAppRuntime(deps, version, request, processRuntime);
    // 增强请求在懒启动期间也能被取消并触发退出，不能再为已关闭的 handler 建 App。
    if (closed) throw new Error("TUI prompt handler is closed");
    const providerEndpointRoutingPort = processRuntime.providerEndpointRoutingPort;
    const browserRuntime = createCliHeadlessBrowserRuntime(
      { browserExecutable, browserState, browserUse },
      deps,
    );
    let createdApp: Awaited<ReturnType<NonNullable<RunDependencies["createZCodeApp"]>>>;
    try {
      createdApp = await createAppFactory({
        modelSelectionMode: "cli-default",
        standaloneSessionControl: true,
        // TUI 交互入口：首个请求不等全部 MCP server；prompt 命令等其他入口保持默认 blocking。
        mcpStartupPolicy: "background",
        browserControlPort: browserRuntime?.browserControlPort,
        env: appEnv,
        projectConfigPath: deps.projectConfigPath,
        ...(providerEndpointRoutingPort ? { providerEndpointRoutingPort } : {}),
        providerRegistry: providerRegistryRuntime.runtime.registryService,
        configuredDefaultModelSelection,
        ...(providerRegistryRuntime.providerRuntimeHeadersPort
          ? {
              providerRuntimeHeadersPort: providerRegistryRuntime.providerRuntimeHeadersPort,
            }
          : {}),
        resume: sessionId !== undefined,
        runtimeConfig: {
          // 旧调用方只传完整根；命令入口则复用底栏与增强器在加载 .env 后固定的同一工作区。
          contextIndexRoot: typeof startupWorkspace === "string" ? startupWorkspace : contextIndexRoot,
          ...(modeState.override ? { mode: modeState.override } : {}),
          ...(toolDisallowlist ? { toolDisallowlist } : {}),
          toolSearch: { mode: toolsearchMode },
          totalTokensReminder: { enabled: totalTokensReminder },
          subagents: { alwaysBackground: agentAlwaysBackground },
          ...(forceMcs ? { midConversationSystem: { mode: "force" as const } } : {}),
          // 首个 app 与 /new、/resume、fork 都经这里创建，mode 因此在进程内一致。
          ...resolveWorkflowModeRuntimeConfig(workflowMode),
          modelStreaming: "on",
          titleGeneration: TUI_TITLE_GENERATION_CONFIG,
          workingDirectory,
        },
        permissionBroker,
        sessionId,
        skipUserConfig: deps.skipUserConfig,
        uiDetectedLocale,
        uiLocale: activeUiLocale,
        userConfigPath: deps.userConfigPath,
        version,
      });
    } catch (error) {
      await runCliCleanupWithTimeout(async () => browserRuntime?.close(), cleanupTimeoutMs);
      throw error;
    }
    if (browserRuntime) browserRuntimes.set(createdApp as object, browserRuntime);
    // 初始化在等待旧身份导入时 TUI 可能已关闭；迟到 App 不能重新成为当前会话。
    if (closed || (sessionId !== undefined && createdApp.sessionId !== sessionId)) {
      // /resume 和 /fork 均在发布、订阅、写历史前核对工厂结果；错目标只关闭，绝不当作新会话。
      await closeApp(createdApp);
      throw new Error(closed ? "TUI prompt handler is closed" : "Standalone session mismatch; input was not submitted.");
    }
    return createdApp;
  };

  const openApp = async (): Promise<CommandCenterApp> => {
    if (closed) throw new Error("TUI prompt handler is closed");
    if (pendingApp) return pendingApp;
    if (!app) return replaceApp(() => createApp(resumeRequest));
    modeState.current = readTuiMode(app, currentCliMode(modeState));
    return app as unknown as CommandCenterApp;
  };

  // 首个订阅可能早于启动屏。App 构造完成不是恢复完成，不能让查询或输入绕过历史读取，
  // 也不能在 --continue 失败后由下一个订阅重新选择别的会话。
  const getApp = async (): Promise<CommandCenterApp> => {
    if (submitPrompt.restoreInitialSession) await submitPrompt.restoreInitialSession();
    return openApp();
  };

  const resumeApp = async (sessionId?: string): Promise<CommandCenterApp> => {
    return await replaceApp(
      async () =>
        await createApp(
          sessionId
            ? {
                continueSession: false,
                resumeSessionId: sessionId,
              }
            : {
                continueSession: true,
              },
        ),
    );
  };

  const newApp = async (): Promise<CommandCenterApp> => {
    return await replaceApp(
      async () =>
        await createApp({
          continueSession: false,
        }),
    );
  };

  const setCliMode = async (nextMode: CliPermissionMode): Promise<CliRuntimeMode> => {
    modeState.override = nextMode;

    if (app) {
      const modeCapableApp = app as ModeCapableApp;
      if (modeCapableApp.setMode) {
        const result = await modeCapableApp.setMode(nextMode);
        modeState.current = readTuiMode(modeCapableApp, result.mode);
        return modeState.current;
      }

      modeCapableApp.runtime.updateConfig({ mode: nextMode });
    }

    modeState.current = app ? readTuiMode(app, nextMode) : nextMode;
    return modeState.current;
  };

  const commandCenter = createCommandCenter({
    forkApp: async (targetCheckpointId) => {
      const activeApp = await getApp();
      if (!ownsApp(activeApp)) throw new Error("The active session changed before the fork started.");
      const result = await activeApp.forkFromCheckpoint?.({ targetCheckpointId });
      if (!result) {
        throw new Error("Forking is not available in this client.");
      }
      // fork 期间用户可发起 /new 或 /resume，旧结果不能排在新命令后面抢回当前会话。
      if (!ownsApp(activeApp)) throw new Error("The active session changed before the fork could be opened.");
      // 空 ID 会被独立恢复入口当作新建；回传父 ID 则会重复申请原执行者的预留。两者都不能接管。
      if (!result.forkedSessionId?.trim() || result.forkedSessionId === activeApp.sessionId ||
          /[\s\p{Cc}]/u.test(result.forkedSessionId)) {
        throw new Error("Invalid fork session ID; the fork was not opened.");
      }
      await replaceApp(
        async () =>
          await createApp({
            continueSession: false,
            resumeSessionId: result.forkedSessionId,
          }),
      );
      return {
        copiedMessageCount: result.copiedMessageCount,
        forkedSessionId: result.forkedSessionId,
        response: `${result.response}\nSwitched to forked session ${result.forkedSessionId}.`,
        restoredFileCount: result.restoredFileCount ?? result.restoredFiles?.length ?? 0,
      };
    },
    getApp,
    getMode: () => currentCliMode(modeState),
    getLocale: () =>
      app?.getLocale?.() ?? resolveDisplayLocale(activeUiLocale, uiDetectedLocale) ?? startupLocale,
    hasSelectableModels: createTuiModelAvailabilityChecker(getApp),
    listCustomCommands: () => listWorkspaceCommands(deps),
    listSessions: () => listSessionsForTui(deps),
    listSkills: () => listSkillsForTui(deps),
    configureApiKey: (options) => configureApiKeyForTui(deps, options),
    login: (options) => loginForTui(deps, options),
    loginBigmodel: (options) => loginBigmodelForTui(deps, options),
    loadCustomCommand: (name) => loadWorkspaceCommand(deps, name),
    newApp,
    recordInputHistory: async (input, kind) => {
      await app?.recordInputHistory?.(input, kind);
    },
    resumeApp,
    saveDefaultModelSelection: async (selection) => {
      const runtime = await processRuntime.providerRegistryRuntimePromise;
      if (!runtime?.modelSelectionConfigRepository) {
        throw new Error("Default model configuration storage is unavailable.");
      }
      await runtime.modelSelectionConfigRepository.saveConfiguredDefault(selection);
    },
    logout: () => logoutForTui(deps),
    setLocale: async (locale) => {
      if (app?.setLocale) {
        const result = await app.setLocale(locale);
        activeUiLocale = locale;
        return result;
      }
      activeUiLocale = locale;
      const persisted = await updateUiLocaleInFileConfig(
        deps.userConfigPath ?? getDefaultConfigPath(),
        locale,
      );
      return {
        configPath: persisted.path,
        locale: resolveDisplayLocale(locale, uiDetectedLocale) ?? "en-US",
        requestedLocale: locale,
      };
    },
    setMode: setCliMode,
    workflowMode,
  });

  const submitPrompt: TuiPromptHandler = async (input, options) => {
    // 命令中心还会处理 /new 和本地命令，不能靠模型查询间接等待启动恢复。
    if (submitPrompt.restoreInitialSession) await submitPrompt.restoreInitialSession();
    const result = await commandCenter(input, options);
    return app ? { ...result, ...(await readTuiSessionMetadata(await getApp())) } : result;
  };

  submitPrompt.setMode = async (nextMode) => ({ mode: await setCliMode(nextMode) });

  submitPrompt.registerPermissionRequester = (requestPermission) => {
    registeredRequestPermission = requestPermission;
    return () => {
      // 只注销自己：重新挂载时新入口先登记，旧入口的迟到注销不能把它清掉。
      if (registeredRequestPermission === requestPermission)
        registeredRequestPermission = undefined;
    };
  };

  submitPrompt.sendInput = async (input, options) => {
    // /enhance 即使绕过了编辑器拦截，也只能回到本地命令中心，不能进入正在运行的回合。
    const command = parseSlashCommand(typeof input === "string" ? input : input.text);
    if (command?.type === "known" && (command.name === "enhance" || command.name === "model" || command.name === "effort")) {
      return {
        kind: "command_result",
        result: await submitPrompt(input, {
          ...options,
          abortSignal: options?.abortSignal ?? new AbortController().signal,
        }),
      };
    }
    const activeApp = await getApp();
    if (activeApp.sendInput) {
      const result = await activeApp.sendInput(input, options);
      if (result.kind !== "started_turn") return result;
      return withTuiMetadata(result.result, activeApp, currentCliMode(modeState));
    }

    return withTuiMetadata(
      await activeApp.submitPrompt(input, options),
      activeApp,
      currentCliMode(modeState),
    );
  };

  // Prompt Enhancer 的 CLI 适配口：复用 TUI 的 lazy App 与当前 session 模型。
  // 与 /enhance、Ctrl+P、--enhance 共用同一路径；后端仍是 core 的 workspace 文本生成。
  submitPrompt.enhancePrompt = async ({ enhancerModel, messages, tools, stream, onTextDelta, abortSignal }) => {
    // getApp 等待懒启动；Esc 可能发生在这段等待中。恢复后必须复核原请求和 App，
    // 不能把上一轮的消息转交给刚切换的会话或已关闭的模型。
    abortSignal.throwIfAborted();
    const owner = await getApp();
    abortSignal.throwIfAborted();
    if (!app || !ownsApp(owner)) throw new Error("ZCode app is unavailable.");
    // 专用模型沿用 /model 的目录校验与默认推理档位，但不写会话；失效时不能换一家发草稿。
    const requested = enhancerModel && {
      providerId: enhancerModel.providerId.trim(),
      modelId: enhancerModel.modelId.trim(),
    };
    const option = requested ? app.getModelOption?.(requested) : undefined;
    const selection = requested
      ? resolveTuiModelSelection(requested.modelId, option ? [option] : [], requested)
      : app.runtime.getSessionModelSelection();
    if (!selection) throw new Error("Select a model before enhancing a prompt.");
    let receivedStreamDelta = false;
    let accepting = true;
    const result = await app.generateWorkspaceText(
      {
        selection,
        messages,
        ...(tools && tools.length > 0 ? { tools } : {}),
        ...(stream ? { stream: true } : {}),
        querySource: "prompt_enhance",
        maxOutputTokens: 16_384,
      },
      {
        abortSignal,
        ...(onTextDelta ? {
          onTextDelta: (text: string) => {
            if (!accepting || !text || abortSignal.aborted || !ownsApp(owner)) return;
            receivedStreamDelta = true;
            onTextDelta(text);
          },
        } : {}),
      },
    ).finally(() => { accepting = false; });
    abortSignal.throwIfAborted();
    if (!ownsApp(owner)) throw new Error("ZCode app is unavailable.");
    // 不能在这里丢掉 finishReason：有文字不代表流正常完成，只有旧端的整包结果可缺省。
    return normalizeCliModelOutput({
      text: result.text,
      finishReason: result.finishReason,
      ...(result.toolCalls?.length ? { toolCalls: result.toolCalls } : {}),
    }, Boolean(tools?.length), receivedStreamDelta);
  };

  attachTuiAppQueries(submitPrompt, getApp);

  if (resumeRequest.continueSession || resumeRequest.resumeSessionId !== undefined) {
    // App 的 resume 标记只安排首次执行前懒恢复。启动屏必须主动恢复并读取转录，不能伪造 /resume
    // 或用户输入；共享同一次启动结果（包括失败），避免 --continue 再选到别的会话。
    const restore = async () => {
      // 恢复是唯一能直接打开初始 App 的入口，不能递归等待自己的 getApp 屏障。
      const owner = await openApp();
      const requireOwner = () => {
        if (!ownsApp(owner)) throw new Error("The active session changed during restoration.");
      };
      requireOwner();
      const resumed = await owner.resume();
      requireOwner();
      const restoredMessages = await owner.loadSessionTranscript?.();
      requireOwner();
      return {
        response: "", sessionId: owner.sessionId, traceId: resumed.traceId ?? owner.traceId,
        resetSessionProjection: true, restoredMessages,
      };
    };
    let startup: ReturnType<typeof restore> | undefined;
    submitPrompt.restoreInitialSession = () => (startup ??= restore());
  }

  submitPrompt.subscribeSessionEvents = (sink: (event: SessionEvent) => void) => {
    if (closed) {
      // close 后不能让迟到的订阅重新把 relay 挂回已释放 runtime。
      return () => undefined;
    }
    const unsubscribe = sessionEventRelay.addSink((event) => {
      // 增强与对话共用 runtime；辅助请求的 model_complete 不得覆盖正在执行回合的状态和上下文用量。
      const { payload } = event;
      if (payload && typeof payload === "object" && "querySource" in payload &&
          (payload.querySource === "prompt_enhance" || payload.querySource === "prompt_enhancer")) return;
      sink(event);
    });
    // 已有 App 由首个 sink 实挂；懒启动与切换统一在 replaceApp 发布时重挂。
    // 每个订阅者都在 getApp 后重挂会重复消费 runtime 的首帧，还可能接回旧实例。
    if (!app && !pendingApp) void getApp().catch(() => undefined);
    return unsubscribe;
  };

  // 主会话 id：给 TUI 做会话闸门用（actor/子会话事件保留子 sessionId 投进同一个 sink 集）。
  // 每次现读而不是缓存：replaceApp 换 app 就换会话，缓存下来的 id 会把整条转写判成外来。
  submitPrompt.getMainSessionId = () => {
    const runtime = (app as { runtime?: { getSessionId?: () => string } } | undefined)?.runtime;
    const sessionId = runtime?.getSessionId?.();
    return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
  };

  submitPrompt.close = async () => {
    closed = true;
    registeredRequestPermission = undefined;
    sessionEventRelay.detach();
    closeHandlerPromise ??= (async () => {
      // Bug 根因：TUI 的 Session 切换和进程退出共用了 App close，不能在 /new 等路径
      // 提前关闭共享 Owner；只有整个 Prompt Handler 终态才做对称 shutdown。
      try {
        await closeApp();
      } finally {
        try {
          await runCliCleanupWithTimeout(
            async () => processRuntime.shutdownTelemetry?.(),
            cleanupTimeoutMs,
          );
        } finally {
          const providerRegistryRuntime = await processRuntime.providerRegistryRuntimePromise;
          providerRegistryRuntime?.dispose();
        }
      }
    })();
    await closeHandlerPromise;
  };

  return submitPrompt;
}
