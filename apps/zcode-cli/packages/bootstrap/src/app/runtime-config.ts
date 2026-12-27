import type { ConfigResult } from "@zcode/adapters/config";
import { GEN_UI_OUTPUT_ROOT_ENV, resolveSharedContextIndexRootDir } from "@zcode/shared/node";
import { resolveInitialModelSelection, type ModelSelection } from "@zcode/provider";
import { resolveBashTimeoutPolicy, type AgentProfile, type AgentRuntimeConfig } from "@zcode/core";
import {
  BUILT_IN_SUBAGENT_NAMES,
  type BuiltInSubagentModelSelectionOverrides,
  type BuiltInSubagentName,
} from "@zcode/shared";
import {
  type CollaborationMode,
  type HookConfigSource,
  type HookEventName,
  type HookMatcherConfig,
  type HooksRuntimeConfig,
  type McpConfigurationSnapshot,
} from "@zcode/contracts";
import { resolveDefaultEmbeddedSearchBackend } from "./embedded-search-backend.js";
import { getProjectMemoryRoot } from "./paths.js";
import type { ZCodeAppOptions } from "./types.js";
import {
  getRegistrySelectionView,
  resolveRegistryModelSelection,
  resolveRegistryOwnedModelSelection,
} from "./provider-registry-selection.js";

interface ResolvedAppRuntimeConfig {
  runtimeConfig: AgentRuntimeConfig;
  untrustedProjectMcpServers: Set<string>;
}

function resolveBuiltInModelChoices(
  runtime: AgentRuntimeConfig["subagents"],
  saved: BuiltInSubagentModelSelectionOverrides | undefined,
  savedInherit: readonly BuiltInSubagentName[] | undefined,
) {
  const builtInModelSelectionOverrides: BuiltInSubagentModelSelectionOverrides = {};
  const builtInModelInheritParent: BuiltInSubagentName[] = [];
  // 按 agent 合并三态而非独立合并两张表：显式跟随要遮住存量覆盖，同层具体模型优先。
  // 两处均缺席才由 Core 按本轮父模型决定是否启用内置默认规则。
  // 原型链上的覆盖可能来自另一会话的配置模板，不是本会话或持久层显式选择的模型。
  const explicit = { ...runtime?.builtInModelSelectionOverrides };
  const persisted = { ...saved };
  for (const name of BUILT_IN_SUBAGENT_NAMES) {
    const inherit = runtime?.builtInModelInheritParent?.includes(name);
    const selection = explicit[name] ?? (inherit ? undefined : persisted[name]);
    if (selection) builtInModelSelectionOverrides[name] = structuredClone(selection);
    else if (inherit || savedInherit?.includes(name)) builtInModelInheritParent.push(name);
  }
  return { builtInModelSelectionOverrides, builtInModelInheritParent };
}

/** 在异步加载项目配置前固定索引根；后续独立后台 App 只继承根，不继承会话权限。 */
export function resolveAppContextIndexRoot(options: ZCodeAppOptions): string {
  return resolveSharedContextIndexRootDir({
    contextIndexRoot: options.runtimeConfig?.contextIndexRoot,
    env: options.env,
  });
}

export function resolveAppRuntimeConfig(input: {
  cliStorageRoot: string;
  contextIndexRoot?: string;
  configResult: ConfigResult;
  options: ZCodeAppOptions;
  persistedMode?: CollaborationMode;
  mcpConfiguration: Partial<McpConfigurationSnapshot>;
  builtInSubagentModelSelectionOverrides?: BuiltInSubagentModelSelectionOverrides;
  builtInSubagentModelInheritParent?: readonly BuiltInSubagentName[];
  pluginHooks?: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  pluginRuntimeFeatures?: AgentRuntimeConfig["runtimeFeatures"];
  subagentOutputRootDir: string;
  subagentProfiles?: readonly AgentProfile[];
  storageRoot?: string;
  workingDirectory: string;
  workspaceIdentity?: string;
}): ResolvedAppRuntimeConfig {
  const {
    cliStorageRoot,
    configResult,
    options,
    persistedMode,
    pluginRuntimeFeatures,
    subagentOutputRootDir,
    subagentProfiles = [],
    workingDirectory,
    workspaceIdentity,
  } = input;
  const userInstructions = options.runtimeConfig?.userInstructions ?? { workingDirectory };
  // 只绑定解析出的副本。原来用原始参数再覆盖解析结果，未知 Provider 会绕过校验，
  // 共用启动参数的会话也会共用可变的 options。
  const initialModelSelection = resolveInitialRegistrySelection(options);
  const requestedTitleGeneration = options.runtimeConfig?.titleGeneration;
  const requestedTitleModelSelection = requestedTitleGeneration?.modelSelection;
  const titleGeneration =
    requestedTitleGeneration === undefined
      ? undefined
      : {
          ...requestedTitleGeneration,
          // 标题生成 sidecar 默认 15s 在慢模型/代理链路下容易超时，
          // 入口层统一补 60s，避免旧 core 默认值或空配置让桌面端继续回落到 15s。
          timeoutMs: requestedTitleGeneration.timeoutMs ?? 60_000,
          // 空 titleGeneration 表示启用默认标题生成，模型必须跟随会话当前模型。
          // 如果这里在草稿 session 创建时固化另一份标题模型，之后切模型只会更新主链路，
          // 首发时的 generate title sidecar 会继续使用切换前的旧 provider/model。
          ...(requestedTitleModelSelection
            ? {
                modelSelection: structuredClone(requestedTitleModelSelection),
              }
            : {}),
        };
  // 配置合并与磁盘 server 的来源标记都在 MCP 配置源完成；这里把 workspace 来源计入待信任集合，
  // 并按 createConfig 的来源给没有标记的显式 server 补标。
  const mcpServers = { ...input.mcpConfiguration.servers };
  const untrustedProjectMcpServers = new Set<string>();
  for (const [name, config] of Object.entries(mcpServers)) {
    if (
      config.source?.kind === "workspace" ||
      (!config.source && configResult.sources.mcp.serverSources[name] === "project")
    ) {
      mcpServers[name] = { ...config, source: { kind: "workspace" } };
      untrustedProjectMcpServers.add(name);
    } else if (!config.source && configResult.sources.mcp.serverSources[name] === "user") {
      // headless 配置也保留用户来源，项目文件损坏不能把用户 MCP 当成待信任声明。
      mcpServers[name] = { ...config, source: { kind: "user" } };
    }
  }
  const runtimeConfig: AgentRuntimeConfig = {
    ...options.runtimeConfig,
    genUiOutputRoot: (options.env ?? process.env)[GEN_UI_OUTPUT_ROOT_ENV],
    contextIndexRoot: input.contextIndexRoot ?? resolveAppContextIndexRoot(options),
    bashTimeoutPolicy:
      options.runtimeConfig?.bashTimeoutPolicy ??
      resolveBashTimeoutPolicy(options.env ?? process.env),
    mode: options.runtimeConfig?.mode ?? persistedMode ?? configResult.config.permission.mode,
    modelSelection: initialModelSelection,
    // 仅接受显式传入的会话级工具面（ZCode Protocol session/create 或 CLI
    // --allowed-tools/--disallowed-tools）。不要从 config.permission.allowedTools
    // 回落：那个键的既有语义是“免审批清单”，把它投影到注册面会让老配置里
    // 只写了几个 allowedTools 的用户突然丢失其余全部工具。
    toolAllowlist: options.runtimeConfig?.toolAllowlist,
    toolDisallowlist: options.runtimeConfig?.toolDisallowlist,
    embeddedSearchBackend:
      options.runtimeConfig?.embeddedSearchBackend ??
      resolveDefaultEmbeddedSearchBackend({
        env: options.env,
      }),
    runtimeFeatures: pluginRuntimeFeatures,
    titleGeneration,
    workingDirectory,
    additionalDirectories: options.additionalDirectories,
    userInstructions: {
      ...userInstructions,
      workingDirectory: userInstructions.workingDirectory ?? workingDirectory,
    },
    skillMetadataBudget:
      options.runtimeConfig?.skillMetadataBudget ?? configResult.config.skills.metadataBudget,
    toolConcurrency: {
      maxConcurrency:
        options.runtimeConfig?.toolConcurrency?.maxConcurrency ??
        configResult.config.toolConcurrency.maxConcurrency,
    },
    modelAnomalyGuard: {
      ...configResult.config.modelAnomalyGuard,
      ...options.runtimeConfig?.modelAnomalyGuard,
    },
    mcp: { ...input.mcpConfiguration, servers: mcpServers },
    // 修复原因（2026-12-20）：`features.compact` 在 adapters/src/config/index.ts:117,284
    // 有写入与读回，但没有任何消费点——用户把自动压缩关掉后仍会被压缩（同一份 features
    // 里 subagent / memory / skill / mcp 都有消费点，只有 compact 漏了）。
    // 这里按同构形状接上：显式 runtimeConfig.compact 优先，其次 features.compact。
    // 注意只关 enabled，microcompact / 阈值等子项仍走各自的默认值。
    compact: {
      ...options.runtimeConfig?.compact,
      enabled: options.runtimeConfig?.compact?.enabled ?? configResult.config.features.compact,
    },
    hooks: mergeRuntimeHooks(
      options.runtimeConfig?.hooks
        ? withHookConfigSource(options.runtimeConfig.hooks, { kind: "internal" })
        : configResult.config.hooks,
      input.pluginHooks,
    ),
    subagents: {
      ...readSubagentStallNotifyOverride(options.env ?? process.env),
      ...options.runtimeConfig?.subagents,
      enabled: options.runtimeConfig?.subagents?.enabled ?? configResult.config.features.subagent,
      outputRootDir: options.runtimeConfig?.subagents?.outputRootDir ?? subagentOutputRootDir,
      ...resolveBuiltInModelChoices(
        options.runtimeConfig?.subagents,
        input.builtInSubagentModelSelectionOverrides,
        input.builtInSubagentModelInheritParent,
      ),
      // 默认继承也是本会话的选择。未指定模型的 profile 同样要复制，避免下一会话给
      // 共享定义补上 modelSelection 后，反向改变当前代理的继承行为。
      profiles: [...(options.runtimeConfig?.subagents?.profiles ?? []), ...subagentProfiles].map(
        (profile) => structuredClone(profile),
      ),
    },
    memory: {
      cliStorageRoot,
      enabled: options.runtimeConfig?.memory?.enabled ?? configResult.config.features.memory,
      ...(options.runtimeConfig?.memory?.extractionEnabled === undefined
        ? {}
        : { extractionEnabled: options.runtimeConfig.memory.extractionEnabled }),
      ...(input.storageRoot ? { storageRoot: input.storageRoot } : {}),
      use: options.runtimeConfig?.memory?.use ?? configResult.config.memory.use,
      workspaceIdentity: workspaceIdentity?.trim() || undefined,
    },
  };
  return {
    runtimeConfig,
    untrustedProjectMcpServers,
  };
}

function withHookConfigSource(
  config: HooksRuntimeConfig,
  source: HookConfigSource,
): HooksRuntimeConfig {
  return {
    ...config,
    events: Object.fromEntries(
      Object.entries(config.events).map(([eventName, matchers]) => [
        eventName,
        matchers?.map((matcher) => ({
          ...matcher,
          hooks: matcher.hooks.map((hook) => ({ ...hook, source: hook.source ?? source })),
        })),
      ]),
    ) as HooksRuntimeConfig["events"],
  };
}

function resolveInitialRegistrySelection(options: ZCodeAppOptions): ModelSelection | undefined {
  const registry = options.providerRegistry;
  const { modelSelection: selection, parentSessionId, taskType = "interactive" } = options.runtimeConfig ?? {};
  if (!registry) return !options.resume && selection ? structuredClone(selection) : undefined;

  if (options.resume || taskType === "fork" || taskType === "selection_side_chat") {
    // 分叉点和辅助对话复制的也是历史意图。旧档位已下架时不能让初始化抛错、阻止打开
    // 已提交的 child，更不能借环境推荐替换它；执行前仍须重新选择完整的公开成员。
    return selection && registry.validateSelection(selection).ok
      ? resolveRegistryModelSelection(registry, selection)?.selection
      : undefined;
  }
  if (selection) return resolveRegistryOwnedModelSelection(registry, selection)?.selection;

  // 子代理的选择只能来自其派生链。没有继承事实不等于创建全新草稿。
  if (parentSessionId || (taskType !== "interactive" && taskType !== "workflow_parent")) {
    return undefined;
  }
  const initial = resolveInitialModelSelection({
    configuredDefault: options.configuredDefaultModelSelection,
    registry: getRegistrySelectionView(registry),
  });
  return initial.source === "none"
    ? undefined
    : resolveRegistryOwnedModelSelection(registry, initial.selection)?.selection;
}

function mergeRuntimeHooks(
  base: HooksRuntimeConfig | undefined,
  pluginHooks: Partial<Record<HookEventName, HookMatcherConfig[]>> | undefined,
): HooksRuntimeConfig | undefined {
  if (!pluginHooks || Object.values(pluginHooks).every((matchers) => !matchers?.length)) {
    return base;
  }

  const mergedEvents: HooksRuntimeConfig["events"] = {
    ...base?.events,
  };
  for (const [eventName, matchers] of Object.entries(pluginHooks) as Array<
    [HookEventName, HookMatcherConfig[]]
  >) {
    if (matchers.length === 0) continue;
    mergedEvents[eventName] = [...(mergedEvents[eventName] ?? []), ...matchers];
  }

  return {
    enabled: true,
    events: mergedEvents,
    maxOutputBytes: base?.maxOutputBytes ?? 32768,
    timeoutMs: base?.timeoutMs ?? 60000,
  };
}

export function runtimeConfigLogContext(
  runtimeConfig: AgentRuntimeConfig,
  workingDirectory: string,
) {
  const memoryRoot = runtimeConfig.memory?.cliStorageRoot
    ? getProjectMemoryRoot(
        runtimeConfig.memory.cliStorageRoot,
        workingDirectory,
        runtimeConfig.memory.workspaceIdentity,
      )
    : undefined;
  return {
    mcpEnabled: runtimeConfig.mcp?.enabled !== false,
    memoryEnabled: runtimeConfig.memory?.enabled !== false,
    memoryExtractionEnabled: runtimeConfig.memory?.extractionEnabled !== false,
    memoryRoot,
    memoryUse: runtimeConfig.memory?.use !== false,
    mcsMode: runtimeConfig.midConversationSystem?.mode,
    mode: runtimeConfig.mode,
    model: runtimeConfig.modelSelection
      ? `${runtimeConfig.modelSelection.providerId}/${runtimeConfig.modelSelection.modelId}`
      : undefined,
    runtimeFeatureBrowserUse: runtimeConfig.runtimeFeatures?.browserUse === true,
    runtimeFeatureNodeRepl: runtimeConfig.runtimeFeatures?.nodeRepl === true,
    // 评测时据此确认 runtime 实际用的 token 预算提醒开关。
    totalTokensReminder: runtimeConfig.totalTokensReminder?.enabled === true,
    // 评测时据此确认 Agent 是否总在后台运行（缺省开启）。
    agentAlwaysBackground: runtimeConfig.subagents?.alwaysBackground !== false,
    // 只在被改过（开发环境变量或 runtimeConfig）时出现，便于确认 ZCODE_SUBAGENT_STALL_NOTIFY_MS 生效值。
    ...(runtimeConfig.subagents?.backgroundStallNotifyMs !== undefined
      ? { subagentStallNotifyMs: runtimeConfig.subagents.backgroundStallNotifyMs }
      : {}),
    workingDirectory,
  };
}

/**
 * 开发与验收用：缩短后台 Agent 无进展提醒的首次阈值（毫秒），便于在真实会话里复现提醒、唤醒与
 * 间隔加倍（07-subagent.md「后台 Agent 无进展提醒」）。
 * - 未设置、不是整数或 ≤ 0：不覆盖，使用 core 的默认值（15 分钟）；
 * - 低于 10 秒：按 10 秒算。每次提醒都会在父会话空闲时开一轮模型调用，间隔从 1 ms 起加倍要几十轮
 *   才到分钟级，误设会短时间内烧掉大量 token（!3563 评审 SG-03）；
 * - 优先级低于 `runtimeConfig.subagents.backgroundStallNotifyMs`（展开顺序在前）。
 * 生效值出现在 runtimeConfigLogContext 的 `subagentStallNotifyMs`。
 */
export const SUBAGENT_STALL_NOTIFY_MS_ENV = "ZCODE_SUBAGENT_STALL_NOTIFY_MS";
export const SUBAGENT_STALL_NOTIFY_MIN_MS = 10_000;

function readSubagentStallNotifyOverride(env: NodeJS.ProcessEnv): {
  backgroundStallNotifyMs?: number;
} {
  const raw = env[SUBAGENT_STALL_NOTIFY_MS_ENV]?.trim() ?? "";
  if (!/^\d+$/.test(raw)) return {};
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return {};
  return { backgroundStallNotifyMs: Math.max(SUBAGENT_STALL_NOTIFY_MIN_MS, value) };
}
