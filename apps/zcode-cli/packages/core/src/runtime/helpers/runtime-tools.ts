import { resolveSharedContextIndexRootDir } from "@zcode/shared/node";
import {
  HookEventName,
  builtInTools,
  createConfiguredHookRunner,
  createInMemoryHookRunner,
  createSessionMailboxHookRegistrations,
  createToolExecutor,
  getCurrentTraceContext,
  registerBuiltInTools,
  traceContextToLogContext,
} from "../deps.js";
import type { HookRunner, SessionId, ToolExecutor, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { AgentRuntimeConfig, AgentRuntimeDeps } from "../types.js";
import { resolveRuntimeEmbeddedSearchEnabled } from "../methods/embedded-search-branch.js";
import { getSessionShellSelectionFromConfig } from "../methods/session-shell-environment.js";
import { createRuntimeSessionModePort } from "../session-mode-port.js";
import { shouldSuppressSealedSubagentBashNotification } from "../../runtime-task/notification-policy.js";
import {
  resolveRuntimeDynamicWorkflowToolSurfaceDeferral,
  resolveBuiltInToolAllowlist,
  resolveRuntimeAgentAlwaysBackground,
  resolveRuntimeDisallowedTools,
  resolveRuntimeDynamicWorkflowToolsIncluded,
} from "./tool-allowlist.js";
import { isStaleBranchRuntimeTaskEvent } from "../methods/queue/generation.js";
import { resolveEnabledProjectMemoryRoot } from "./project-memory.js";
import { sessionHasLoadedSkill } from "../../agent/loaded-skills.js";
import { claimToolRegistry, ToolRegistryImpl, type ToolEntry } from "../../tool/index.js";
import { sessionControlForRuntime } from "../../tool/session-control/contract.js";
import {
  createMcpServerWaitPort,
  describeUnavailableMcpTool,
  resolveUnregisteredMcpTool,
} from "../methods/mcp.js";

const DEFAULT_SUBAGENT_BACKGROUND_BASH_MAX_MS = 3_600_000;
const EMPTY_RUNTIME_HOOK_CONFIG = Object.freeze({
  enabled: false,
  events: Object.freeze({}),
  maxOutputBytes: 32_768,
  timeoutMs: 60_000,
});

// 冷恢复会在 executor 创建后补回 memory.workspaceIdentity。与会话持久化一样，优先用
// Host 本次给出的身份；旧入口只给 memory 身份时，主工具与子代理也必须命中同一实例。
export function resolveRuntimeWorkspaceIdentity(
  config: AgentRuntimeConfig,
): AgentRuntimeConfig["workspaceIdentity"] {
  const identity = config.workspaceIdentity?.trim() || config.memory?.workspaceIdentity?.trim();
  return (identity || undefined) as AgentRuntimeConfig["workspaceIdentity"];
}

export function initializeRuntimeTooling(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
  sessionId: SessionId,
): { executor: ToolExecutor; hookRunner?: HookRunner } {
  // 直接改 registry 也必须让下一次 getTools 重建。MCP、页面工具和分支刷新在整批提交后
  // 仍由 invalidateToolCache 通知上下文，不能在增删每一项时发布半份目录。
  const owner = new WeakRef(runtime);
  claimToolRegistry(runtime.registry, () => {
    const current = owner.deref();
    if (current) current.cachedTools = null;
  });
  snapshotToolRegistrationConfig(runtime.config);
  // 直建 runtime 也要在父会话装配时固定完整根，避免子代理晚启动时重新读取另一份环境。
  runtime.config.contextIndexRoot = resolveSharedContextIndexRootDir({
    contextIndexRoot: runtime.config.contextIndexRoot,
  });
  const bindings = registerRuntimeBuiltInTools(runtime, deps);
  const hookRunner = createRuntimeHookRunner(runtime, deps, sessionId);
  return {
    executor: deps.toolExecutor ?? createRuntimeToolExecutor(runtime, deps, hookRunner, bindings),
    hookRunner,
  };
}

function snapshotToolRegistrationConfig(config: AgentRuntimeConfig): void {
  // 构造器只浅拷贝 config。宿主复用并改写这些输入时，shell 初始化或工作流激活会拿到
  // 另一个工作区的名单和变体参数。固定启动输入，激活态仍由当前 Runtime 实时决定。
  if (config.toolAllowlist) config.toolAllowlist = Object.freeze([...config.toolAllowlist]);
  if (config.toolDisallowlist) config.toolDisallowlist = Object.freeze([...config.toolDisallowlist]);
  if (config.bashTimeoutPolicy) {
    const { defaultTimeoutMs, maxTimeoutMs } = config.bashTimeoutPolicy;
    config.bashTimeoutPolicy = Object.freeze({ defaultTimeoutMs, maxTimeoutMs });
  }
  if (config.subagents) config.subagents = { ...config.subagents };
  if (config.runtimeFeatures) config.runtimeFeatures = { ...config.runtimeFeatures };
  // 保留冷恢复对本实例身份的补写，但不能把宿主下一次复用对象的身份带进本实例。
  if (config.memory) config.memory = { ...config.memory };
}

function registerRuntimeBuiltInTools(runtime: AgentRuntimeInternal, deps: AgentRuntimeDeps) {
  const nodeReplEnabled = runtime.config.runtimeFeatures?.nodeRepl === true;
  // 可信绑定要读取宿主 context；注册与执行共用这次准入，不能初始化两次得出不同的工具面。
  const sessionControl = sessionControlForRuntime(
    deps.sessionControl,
    runtime.config.taskType,
    runtime.sessionId,
  );
  runtime.sessionControlKind = sessionControl?.kind;
  const browserUseEnabled = resolveRuntimeBrowserUseEnabled(runtime, deps);
  const options = {
    bashTimeoutPolicy: runtime.config.bashTimeoutPolicy,
    includeSkill: Boolean(runtime.skillPort),
    includeAgent: Boolean(runtime.subagentPort),
    includeSendMessage: runtime.subagentPort?.sendMessage !== undefined,
    includeRespondToCoordinator:
      runtime.config.taskType === "subagent_child" && Boolean(deps.coordinatorResponsePort),
    // submit_result 只在注入了 workflowSubmitPort 的 workflow actor 会话注册。以端口存在为门，
    // 与 taskType 无关：workflow actor 是 workflow_child，其 runtimeScope 目前是 "main"。
    includeSubmitResult: Boolean(deps.workflowSubmitPort),
    // mono 子代理：typed 声明。门仍是端口。
    ...(deps.workflowSubmitSchema === undefined
      ? {}
      : { submitResultSchema: deps.workflowSubmitSchema }),
    // escalate 与 submit_result 同门同理由：端口在场即注册（不做 opt-in：最可能撞墙的 actor 恰是作者没标记的那个）。
    includeEscalate: Boolean(deps.workflowEscalatePort),
    includeWorkflow: Boolean(deps.workflowPort),
    sessionControlKind: runtime.sessionControlKind,
    includeAutomation: Boolean(deps.automationPort) && runtime.config.taskType !== "subagent_child",
    // offPeakPort 只在 host 下发 offPeakToolEnabled 时注入（灰度/远程门在 host 端），
    // 端口存在即代表曝光允许；subagent 子会话与 automation 同规则不暴露。
    includeOffPeak: Boolean(deps.offPeakPort) && runtime.config.taskType !== "subagent_child",
    // 话题资源只在 App 托管运行时可读；CLI 不知道会话是否为机器人会话，授权在调用时按可信输入校验。
    includeTopicResource: Boolean(deps.topicResourcePort),
    // 动态工作流灰度门：与 off-peak 相反，
    // 这里不能用端口在场做判据——十个工具的端口在任何 CLI 里都装配齐全，灰度是 Host 的决定。
    // 取值收在 tool-allowlist.ts，与分支刷新那个入口共用同一个推导。
    includeDynamicWorkflow: resolveRuntimeDynamicWorkflowToolsIncluded(runtime),
    agentAlwaysBackground: resolveRuntimeAgentAlwaysBackground(runtime.config),
    includePluginDiscovery:
      Boolean(deps.pluginDiscoveryPort) && runtime.config.taskType !== "subagent_child",
    // 与 MCP 会话同门（agent-runtime 在有 mcpPort 时创建会话）；本轮是否可见由 getTools(model) 决定。
    includeMcpServerWait: Boolean(deps.mcpPort),
    // 修复原因：browserControlPort 只是宿主能力，不应隐式暴露高权限 node_repl。
    // node_repl/browser-use 由 ZCode 官方 browser-use 插件启停推导出的 runtimeFeatures 控制。
    includeNodeRepl: nodeReplEnabled,
    includeBrowserUse: browserUseEnabled,
    embeddedSearchEnabled: resolveRuntimeEmbeddedSearchEnabled(runtime),
    allowedTools: resolveBuiltInToolAllowlist(runtime.config),
    // workflow_child 的结构性禁用（CreateWorkflow/SaveWorkflow 因 alwaysAsk 隐形挂起；
    // ResumeWorkflowRun 已免确认但因「child 内不得再编排」仍在列）在 helper
    // 里与 turn 级名单合并，见 tool-allowlist.ts 的根因注释。
    disallowedTools: resolveRuntimeDisallowedTools(runtime.config),
  };
  const registry = runtime.registry;
  if (!deps.toolRegistry && deps.workflowSubmitSchema === undefined && registry instanceof ToolRegistryImpl) {
    // 先按本次端口和权限筛选，再复用索引。只收集声明，不把 deps、回调或 actor schema 交给缓存。
    const entries: ToolEntry[] = [];
    registerBuiltInTools({ register: (entry) => entries.push(entry) }, options);
    registry.initializeBuiltIns(entries);
  } else if (deps.toolRegistry) {
    // 注入目录可能预装了全量内置工具。只撤销未通过门的旧能力，保留自定义工具和注册顺序。
    const preloaded = new Set<string>();
    for (const { metadata } of builtInTools) {
      if (registry.has(metadata.name)) preloaded.add(metadata.name);
    }
    registerBuiltInTools({
      register(entry, flags) {
        const name = entry.metadata.name;
        // 默认目录的 get 返回只读视图，定义身份与别名恢复由 register 自己核对。
        if (
          preloaded.delete(name) &&
          !(registry instanceof ToolRegistryImpl) &&
          registry.get(name) === entry &&
          !entry.aliases?.some((alias) => !registry.has(alias))
        ) return;
        registry.register(entry, flags);
      },
    }, options);
    for (const name of preloaded) registry.unregister(name);
  } else {
    registerBuiltInTools(registry, options);
  }
  return { browserUseEnabled, sessionControl };
}

function createRuntimeHookRunner(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
  sessionId: SessionId,
): HookRunner | undefined {
  const hookRunner =
    deps.hookRunner ??
    ((runtime.config.hooks?.enabled || deps.workspaceHookSnapshot) && deps.executionPort
      ? createConfiguredHookRunner({
          config: runtime.config.hooks ?? EMPTY_RUNTIME_HOOK_CONFIG,
          emitEvent: async (event) => {
            await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
          },
          executionPort: deps.executionPort,
          getWorkingDirectory: () => runtime.workingDirectory,
          logger: runtime.logger,
          workspaceHookAdmission: deps.workspaceHookAdmission,
          workspaceHookSnapshot: deps.workspaceHookSnapshot,
        })
      : undefined);

  return deps.sessionMailboxPort
    ? withRuntimeMailbox(runtime, sessionId, deps.sessionMailboxPort, hookRunner)
    : hookRunner;
}

type RuntimeMailbox = NonNullable<AgentRuntimeDeps["sessionMailboxPort"]>;

function withRuntimeMailbox(
  runtime: AgentRuntimeInternal,
  sessionId: SessionId,
  mailbox: RuntimeMailbox,
  base: HookRunner | undefined,
): HookRunner {
  // 注入的 runner 可被宿主长期持有，register 没有对应的注销接口。旧实现会永远保留旧
  // runtime，还会在其他会话的事件里读走它的邮件。现在借用方只调用 run，不回写任何回调。
  let local: { generation: number; runner: HookRunner } | undefined;
  return {
    async run(input, options) {
      const generation = runtime.branchGeneration;
      const result = base ? await base.run(input, options) : { additionalContexts: [] };
      if (
        input.sessionId !== sessionId ||
        runtime.shutdownSignal.aborted ||
        options?.signal?.aborted ||
        generation !== runtime.branchGeneration ||
        input.hookEventName === HookEventName.SessionStart ||
        input.hookEventName === HookEventName.PreToolUse ||
        input.hookEventName === HookEventName.PermissionRequest
      ) return result;

      if (local?.generation !== generation) {
        local = { generation, runner: createMailboxRunner(runtime, sessionId, mailbox, generation) };
      }
      const signal = options?.signal
        ? AbortSignal.any([runtime.shutdownSignal, options.signal])
        : runtime.shutdownSignal;
      const mail = await local.runner.run(input, { ...options, signal });
      if (signal.aborted || generation !== runtime.branchGeneration || !mail.additionalContexts.length) {
        return result;
      }
      // 邮箱只会追加上下文或要求 Stop 继续，不覆盖原 runner 的拒绝、原因、输入等决定。
      return {
        ...result,
        additionalContexts: [...result.additionalContexts, ...mail.additionalContexts],
        ...(mail.stopShouldContinue ? { stopShouldContinue: true } : {}),
      };
    },
  };
}

function createMailboxRunner(
  runtime: AgentRuntimeInternal,
  sessionId: SessionId,
  mailbox: RuntimeMailbox,
  generation: number,
): HookRunner {
  const stale = () => runtime.shutdownSignal.aborted || runtime.branchGeneration !== generation;
  const hooks = createSessionMailboxHookRegistrations({
    mailbox: {
      async drainUnread(request, options) {
        if (stale() || options?.signal?.aborted) return [];
        const messages = await mailbox.drainUnread(request, options);
        // 端口可能未响应取消。只在当前实例/分支继续，避免其回调在 Hook 超时之后仍触发 steer。
        if (stale() || options?.signal?.aborted) return [];
        return messages.filter((message) => message.toSessionId === sessionId);
      },
    },
    enqueuePendingInput: async (input, traceContext) => {
      if (stale()) return;
      const result = await runtime.steerTurn({
        delivery: "guide",
        expectedTurnId: traceContext.turnId,
        input,
        traceContext,
      });
      if (result.kind === "rejected") {
        runtime.logger?.warn("Session mailbox input was not queued", {
          ...traceContextToLogContext(traceContext),
          event: "session.mailbox.queue_rejected",
          module: "core.runtime",
          reason: result.reason,
          status: "completed",
        });
      }
    },
    sessionId,
  });
  return createInMemoryHookRunner({
    hooks,
    emitEvent: async (event) => {
      if (stale() || isStaleBranchRuntimeTaskEvent(runtime, event)) return;
      await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
    },
    logger: runtime.logger,
  });
}

function createRuntimeToolExecutor(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
  hookRunner: HookRunner | undefined,
  { browserUseEnabled, sessionControl }: ReturnType<typeof registerRuntimeBuiltInTools>,
): ToolExecutor {
  // 宿主可能复用 deps 创建下一个 Agent。执行期不能再从原对象读取另一实例的写入根，
  // 也不应为这一个字段让回调持有整份启动依赖；未指定时仍使用本实例冷恢复后的配置。
  const { memoryRoot } = deps;
  return createToolExecutor({
    agentTelemetry: runtime.agentTelemetry.port,
    agentTelemetryActorKind: runtime.agentTelemetry.actorKind,
    registry: runtime.registry,
    permissionService: runtime.permissionService,
    permissionBroker: runtime.permissionBroker,
    emitEvent: async (event) => {
      await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
    },
    enqueueBackgroundTaskNotification: (notification) => {
      runtime.enqueueBackgroundTaskNotification(notification);
    },
    shouldEnqueueBackgroundTaskNotification: (input) =>
      shouldEnqueueRuntimeBackgroundTaskNotification(runtime, input),
    logger: runtime.logger,
    backgroundTaskControlPort: {
      stopBackgroundTask: runtime.stopBackgroundTask.bind(runtime),
    },
    executionPort: deps.executionPort,
    browserControlPort: browserUseEnabled ? deps.browserControlPort : undefined,
    browserDocumentationRoot: browserUseEnabled
      ? runtime.config.runtimeFeatures?.browserDocumentationRoot
      : undefined,
    fileSystemPort: deps.fileSystemPort,
    httpClientPort: deps.httpClientPort,
    imageProcessorPort: deps.imageProcessorPort,
    // 合并删除旧模型连接时曾漏掉此端口；Read 分页渲染与整份 PDF 页数检查仍依赖宿主注入。
    pdfDocumentPort: deps.pdfDocumentPort,
    embeddedSearchBackend: runtime.config.embeddedSearchBackend,
    nativeSearchEnhancementsEnabled: runtime.config.nativeSearchEnhancementsEnabled,
    skillPort: deps.skillPort,
    subagentPort: runtime.subagentPort,
    coordinatorResponsePort: deps.coordinatorResponsePort,
    workflowSubmitPort: deps.workflowSubmitPort,
    workflowEscalatePort: deps.workflowEscalatePort,
    webSearchBudget: deps.webSearchBudget,
    artifactStore: deps.artifactStore,
    sessionControl,
    automationPort: deps.automationPort,
    offPeakPort: deps.offPeakPort,
    topicResourcePort: deps.topicResourcePort,
    pluginDiscoveryPort: deps.pluginDiscoveryPort,
    sessionStore: deps.sessionStore,
    sessionModePort: createRuntimeSessionModePort(runtime),
    workflowPort: deps.workflowPort,
    dynamicWorkflowRunPort: deps.dynamicWorkflowRunPort,
    dynamicWorkflowSnippetPort: deps.dynamicWorkflowSnippetPort,
    modelCatalogPort: deps.modelCatalogPort,
    runtimeTaskRegistry: runtime.runtimeTaskRegistry,
    registerResidencyBlockingWork: (work) => {
      void runtime.trackResidencyBlockingWork(work).catch(() => undefined);
    },
    readFileState: runtime.readFileState,
    // 工作流创作工具的技能门（tool/handlers/workflow-skill-gate.ts）：按模型此刻看得见的历史回答
    // 「读过技能没有」。只在会话真有 Skill 工具时给探针——没有 skillPort 的会话装不上那个技能，
    // 门若仍然在场就成了一道谁也过不去的墙。
    ...(deps.skillPort === undefined
      ? {}
      : {
          hasLoadedSkill: (skillName: string) =>
            sessionHasLoadedSkill(runtime.messageHistory.borrowReadOnlyRuntimeEntries(), skillName),
        }),
    // Skill 工具的未激活提示（tool/handlers/skill.ts）：只读 runtime 自己的激活态，每次调用现取，
    // 所以 `/workflow` 激活之后的下一次 Skill 调用就读到 "none"。
    getDynamicWorkflowToolSurfaceDeferral: () =>
      resolveRuntimeDynamicWorkflowToolSurfaceDeferral(runtime),
    describeUnavailableTool: (toolName, model) =>
      describeUnavailableMcpTool(runtime, toolName, model) ||
      describeUnavailableBuiltInTool(runtime, toolName),
    ...(deps.mcpPort === undefined
      ? {}
      : {
          mcpServerWaitPort: createMcpServerWaitPort(runtime),
          resolveUnregisteredTool: (toolName, options) =>
            resolveUnregisteredMcpTool(runtime, toolName, options),
        }),
    subagentBackgroundBashMaxMs:
      runtime.config.taskType === "subagent_child"
        ? normalizeSubagentBackgroundBashMaxMs(runtime.config.subagents?.backgroundBashMaxMs)
        : undefined,
    getBashShellSelection: () => getSessionShellSelectionFromConfig(runtime.config),
    hookRunner,
    getWorkingDirectory: () => runtime.workingDirectory,
    setWorkingDirectory: runtime.setWorkingDirectory.bind(runtime),
    getWorkspaceRoot: () => runtime.workspaceRoot,
    getWorkspaceIdentity: () => resolveRuntimeWorkspaceIdentity(runtime.config),
    workspaceKey: runtime.config.workspaceKey,
    remoteSessionId: runtime.config.remoteSessionId,
    clientMode: runtime.config.clientMode,
    deliveryKind: runtime.config.deliveryKind,
    // memoryRoot 是 Write/Edit 的项目记忆权限边界，不能让启用记忆把检索切到另一份开关文件。
    contextIndexRoot: runtime.config.contextIndexRoot,
    indexWorkspaceRoot: runtime.config.subagentContext?.indexWorkspaceRoot,
    runtimeShutdownSignal: runtime.shutdownSignal,
    getMemoryRoot: () => memoryRoot ?? resolveEnabledProjectMemoryRoot(runtime.config, runtime.workspaceRoot),
    runtimeScope: runtime.config.taskType === "subagent_child" ? "subagent" : "main",
    syncSubagent:
      runtime.config.taskType === "subagent_child" &&
      runtime.config.subagents?.startedInForeground === true,
    permissionTimeoutMs: runtime.config.permissionTimeoutMs,
    sessionId: runtime.sessionId,
    traceContext: runtime.rootTraceContext,
    getMode: () => runtime.config.mode ?? "yolo",
    maxConcurrency: runtime.config.toolConcurrency?.maxConcurrency,
  });
}

/**
 * MCP 之外的未注册工具报错后缀，判定顺序见 docs/model-tool-call-validation.md「未知工具的后缀」。
 * 修复原因：原来只有 MCP 工具有后缀。大小写写错、调用已移除的 Grep/Glob、子代理里调用没有提供的内置工具时，
 * 模型只看到 "No such tool available"，不知道该换哪个工具，容易重复同一个调用。
 */
function describeUnavailableBuiltInTool(runtime: AgentRuntimeInternal, toolName: string): string {
  // embedded search 不注册 Grep/Glob，但它们仍在 builtInTools 里，所以排在内置工具判定之前。
  if (toolName === "Grep" || toolName === "Glob") {
    if (!runtime.registry.has("Bash")) return `. ${toolName} is disabled for this session.`;
    return toolName === "Grep"
      ? ". Grep is not available in this session — search file contents with `grep` via the Bash tool instead."
      : ". Glob is not available in this session — find files with `find` via the Bash tool instead.";
  }
  if (builtInTools.some((entry) => entry.metadata.name === toolName)) {
    return runtime.config.taskType === "subagent_child"
      ? `. ${toolName} is not available inside subagents. Complete the task with the tools provided and return your findings in your final response.`
      : `. ${toolName} is not among the tools available here. Continue with the tools you have.`;
  }
  const lowerName = toolName.toLowerCase();
  const matches = runtime.registry.list().filter((name) => name.toLowerCase() === lowerName);
  return matches.length === 1 ? `. Tool names are case-sensitive: call ${matches[0]} instead.` : "";
}

function resolveRuntimeBrowserUseEnabled(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
): boolean {
  return (
    runtime.config.runtimeFeatures?.browserUse === true && deps.browserControlPort !== undefined
  );
}

function shouldEnqueueRuntimeBackgroundTaskNotification(
  runtime: AgentRuntimeInternal,
  input: {
    status: string;
    taskId: string;
    toolName: string;
    traceContext: TraceContext;
  },
): boolean {
  if (runtime.shuttingDown) {
    runtime.logger?.info?.("Suppressed background task notification during runtime shutdown", {
      ...traceContextToLogContext(input.traceContext),
      event: "runtime.background_task_notification.shutdown_suppressed",
      module: "core.runtime",
      taskId: input.taskId,
      taskStatus: input.status,
      toolName: input.toolName,
    });
    return false;
  }
  const registryTask = runtime.runtimeTaskRegistry.get(input.taskId);
  if (
    !shouldSuppressSealedSubagentBashNotification({
      isSubagentChildRuntime: runtime.config.taskType === "subagent_child",
      notificationSealed: runtime.backgroundTaskNotificationsSealed,
      registryTask,
      toolName: input.toolName,
    })
  ) {
    return true;
  }
  runtime.logger?.info?.("Suppressed sealed subagent background Bash notification", {
    ...traceContextToLogContext(input.traceContext),
    event: "runtime.background_task_notification.suppressed",
    module: "core.runtime",
    reason: runtime.backgroundTaskNotificationSealReason,
    taskId: input.taskId,
    taskStatus: input.status,
    toolName: input.toolName,
  });
  return false;
}

function normalizeSubagentBackgroundBashMaxMs(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_SUBAGENT_BACKGROUND_BASH_MAX_MS;
  }
  return Math.trunc(value);
}
