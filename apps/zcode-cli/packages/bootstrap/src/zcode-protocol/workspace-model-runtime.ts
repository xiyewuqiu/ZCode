/* eslint-disable max-lines -- workspace 模型协议与兼容请求处理仍集中在本文件。 */
import { createInMemorySessionEventStore } from "@zcode/adapters/storage";
import type { WorkspaceId } from "@zcode/contracts";
import {
  ZCODE_REPLY_LANGUAGE_REQUEST_TIMEOUT_MS,
  zcodeProtocolMethods,
  zcodeProviderTestModelConnectivityParamsSchema,
  zcodeProviderListRemoteModelsParamsSchema,
  zcodeSessionReadReplyLanguageResultSchema,
  zcodeWorkspaceReadPresentationParamsSchema,
  type RemoteModelWireEntry,
  type ZCodeWorkspaceRef,
} from "@zcode/shared";
import {
  isExecutionOnlyProvider,
  modelTokenLimit,
  sameModelIdentity,
} from "../app/provider-registry-selection.js";
import type { ZCodeApp, ZCodeAppOptions } from "../app/types.js";
import { acquireSessionResidencyFinalization } from "../session-execution/index.js";
import { listProtocolSlashCommands } from "./slash-commands.js";
import {
  parseParams,
  ProtocolRequestError,
  protocolTraceFromTraceContext,
  type ZCodeProtocolAgentServerContext,
  type ZCodeProtocolSessionRecord,
} from "./server-types.js";
import { createProviderRuntimeHeadersPort } from "./provider-runtime-headers.js";
import { offPeakLifecycleNotificationSchema } from "@zcode/shared";
import { projectRemoteModelEntries } from "@zcode/shared";
import { V4_NOTIFICATIONS } from "@zcode/shared/zcode-protocol-v4";

/** 从工作区配置发现命令目录，不为展示请求创建临时 App。 */
export async function readWorkspacePresentation(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeWorkspaceReadPresentationParamsSchema, rawParams);
  return {
    workspace: params.workspace,
    mode: "yolo" as const,
    slashCommands: await listProtocolSlashCommands({
      // 灰度门是 Host 判定的 workspace 级事实，目录装配读进程缓存。
      dynamicWorkflowEnabled: context.appRuntimePreferences.dynamicWorkflowEnabled,
      env: context.deps.env,
      logger: context.logger,
      pluginPreparation: context.deps?.pluginPreparation,
      pluginDiscovery: context.deps?.pluginDiscovery,
      workspaceIdentity: params.workspace.workspaceIdentity,
      remoteSessionId: params.workspace.remoteSessionId,
      workingDirectory: params.workspace.workspacePath,
    }),
  };
}

/** 按请求的模型选择测试连接；结果返回前复核原工作区和借用实例。 */
export async function testProviderModelConnectivity(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
) {
  const params = parseParams(zcodeProviderTestModelConnectivityParamsSchema, rawParams);
  return withWorkspaceProviderApp(context, params.workspace, "provider-connectivity", abortSignal, async (app) => {
    await app.testModelConnectivity({ selection: params.selection }, { abortSignal });
    return { success: true as const };
  });
}

// 点查是可选的宿主能力。只有接口缺席才从本次公开目录建立供应商内索引，
// 不能把点查未命中当成回退信号，也不能拿当前借用会话的模型来补同名成员。
function providerModelLookup(app: ZCodeApp, providerId: string) {
  // 旧宿主可能把临时执行成员也放入公开索引，不能将其窗口当成会话常驻能力。
  if (isExecutionOnlyProvider(providerId)) return () => undefined;
  if (app.getModelOption) {
    const getModelOption = app.getModelOption.bind(app);
    return (modelId: string) => {
      const target = { providerId, modelId };
      const option = getModelOption(target);
      // 兼容只返回容量的旧宿主；若明确返回了身份，则不能借用同名异源或已停用条目。
      if (option?.disabledReason !== undefined || (option?.ref && !sameModelIdentity(option.ref, target))) {
        return undefined;
      }
      return option;
    };
  }
  const models = new Map(
    app.listModels()
      .filter(({ ref, disabledReason }) => ref.providerId === providerId && disabledReason === undefined)
      .map((option) => [option.ref.modelId, option] as const),
  );
  return (modelId: string) => models.get(modelId);
}

/**
 * 发现供应商远端模型。仅借用项目键、路径、身份和远端连接都匹配且就绪的实例，
 * 无匹配时创建临时 App 并在探测结束后关闭；被发现不代表已加入可执行目录。
 */
export async function listProviderRemoteModels(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
) {
  const params = parseParams(zcodeProviderListRemoteModelsParamsSchema, rawParams);
  return withWorkspaceProviderApp(
    context,
    params.workspace,
    "provider-list-remote-models",
    abortSignal,
    async (app, assertOwner) => {
      const { providerId } = params;
      const listing = await app.listRemoteModels({ providerId }, { abortSignal });
      // 发现端点可能忽略取消；在读取能力前复核，不能等旧 App 的结果投影完才丢弃。
      assertOwner();
      // 发现提示只按型号查外部目录，不能盖过当前供应商的个人规则。未加入 Registry
      // 的远端成员仍然可发现，不把它们误作可执行候选，也不把未知图片能力写成 false。
      const lookup = providerModelLookup(app, providerId);
      const models = listing.models.map((entry: RemoteModelWireEntry) => {
        const option = lookup(entry.modelId);
        return {
          ...entry,
          contextWindow: modelTokenLimit(option ? option.contextWindow : entry.contextWindow),
          ...(option ? { supportsImage: option.properties?.inputFormat?.supportsImage } : {}),
        };
      });
      return { endpoint: listing.endpoint, models: projectRemoteModelEntries(models) };
    },
  );
}

const PROVIDER_PROBE_OWNER_CHANGED = -32010;

async function withWorkspaceProviderApp<T>(
  context: ZCodeProtocolAgentServerContext,
  workspace: ZCodeWorkspaceRef,
  reason: "provider-connectivity" | "provider-list-remote-models",
  abortSignal: AbortSignal | undefined,
  run: (app: ZCodeApp, assertOwner: () => void) => Promise<T>,
): Promise<T> {
  const assertCurrent = () => {
    abortSignal?.throwIfAborted();
    context.assertServing?.();
  };
  assertCurrent();
  // 跨进程 watcher 可能漏掉原子替换，两个探测入口都先刷新正式 Registry。
  await context.deps.refreshProviderRegistry?.(reason);
  assertCurrent();
  // 同项目 worktree 可共用 workspaceKey，重连也可保留原身份。借用旧 App 会让
  // Provider 鉴权反向请求随旧连接发出，不能只按项目或路径命中。
  const matches = (target: ZCodeWorkspaceRef) =>
    target.workspaceKey === workspace.workspaceKey &&
    target.workspacePath === workspace.workspacePath &&
    (target.workspaceIdentity?.trim() || target.workspacePath) ===
      (workspace.workspaceIdentity?.trim() || workspace.workspacePath) &&
    (target.remoteSessionId?.trim() || undefined) === (workspace.remoteSessionId?.trim() || undefined);
  const eligible = (id: string, record: ZCodeProtocolSessionRecord) =>
    matches(record.workspace) && !context.isSessionHandingOff?.(id) &&
    (context.sessionLifecycle?.isReady(id) ?? true) && context.sessions.get(id) === record;
  const active = Array.from(context.sessions.entries()).find(([id, record]) => eligible(id, record));
  if (active) {
    // 工作区请求没有 session 级租约。同步借用并绑定原实例，不随同名会话换绑，也不锁定当前 turn。
    const [id, owner] = active;
    const { app } = owner;
    const runtime = app.runtime;
    const release = acquireSessionResidencyFinalization(owner);
    const assertOwner = () => {
      assertCurrent();
      if (!eligible(id, owner) || owner.app !== app || app.runtime !== runtime) {
        throw new ProtocolRequestError(PROVIDER_PROBE_OWNER_CHANGED, "Provider probe owner changed");
      }
    };
    try {
      assertOwner();
      const result = await run(app, assertOwner);
      assertOwner();
      return result;
    } finally {
      release();
    }
  }

  const app = await createWorkspaceZCodeApp(context, workspace, {
    env: context.deps.env,
    eventStore: createInMemorySessionEventStore(),
    runtimeConfig: { workingDirectory: workspace.workspacePath },
    sessionStore: context.deps.sessionStore,
    version: context.deps.version,
  });
  let result: T;
  try {
    assertCurrent();
    result = await run(app, assertCurrent);
  } finally {
    await app.close?.();
  }
  assertCurrent();
  return result;
}

/** 装配会话或临时 App，按协议目标注入工作区、远端连接和请求级端口。 */
export async function createWorkspaceZCodeApp(
  context: ZCodeProtocolAgentServerContext,
  workspace: ZCodeWorkspaceRef,
  options: Omit<ZCodeAppOptions, "providerRegistry">,
): Promise<ZCodeApp> {
  const providerRuntimeHeadersPort =
    options.providerRuntimeHeadersPort ?? createProviderRuntimeHeadersPort(context, workspace);
  const readReplyLanguage = options.readReplyLanguage ?? createReplyLanguageReader(context);
  // 工作区级临时 App 不经过 session/create；和常驻 App 一样只信本次协议目标，
  // 避免同一路径的旧连接通过 options 或进程环境串到新的索引实例。
  const workspaceIdentity = workspace.workspaceIdentity?.trim() || undefined;
  const remoteSessionId = workspace.remoteSessionId?.trim() || undefined;
  // App 装配会等待项目配置和插件。调用方复用参数时，主模型、推荐、标题和子代理都要
  // 保留本次请求的选择；只复制这些纯数据，不能克隆含端口、回调的整个 App 配置。
  const { modelSelection, titleGeneration, subagents } = options.runtimeConfig ?? {};
  const { configuredDefaultModelSelection } = options;
  return context.deps.createZCodeApp({
    ...options,
    ...(configuredDefaultModelSelection
      ? { configuredDefaultModelSelection: structuredClone(configuredDefaultModelSelection) }
      : {}),
    // Hook Trust 等对外字段用会话所属 workspace 的 key；受管 worktree 会话 = 项目 key。
    workspaceKey: workspace.workspaceKey,
    onOffPeakLifecycleEvent: (event) =>
      context.notify({
        method: V4_NOTIFICATIONS.offPeakLifecycle,
        params: offPeakLifecycleNotificationSchema.parse(event),
      }),
    includeVisualize: true,
    platform: context.deps.platform,
    providerRuntimeHeadersPort,
    readReplyLanguage,
    runtimeConfig: {
      ...options.runtimeConfig,
      ...(modelSelection ? { modelSelection: structuredClone(modelSelection) } : {}),
      ...(titleGeneration ? { titleGeneration: structuredClone(titleGeneration) } : {}),
      ...(subagents ? { subagents: structuredClone(subagents) } : {}),
      // createZCodeApp 会把 workingDirectory 规范化为执行 cwd。把协议入口的
      // workspacePath 单独注入 runtime，session 持久化才能保留本地 workspaceKey 的路径表示。
      workspacePath: workspace.workspacePath,
      // 远端 session 是 shared-host CUA 的第二层隔离边界：不能只传 workspacePath/identity，
      // 否则同一远端 workspace 的不同 attachment 会复用 Accessibility frame/action 状态。
      // 放在这个 helper 里而不是各调用点，是为了两条 session 创建路径都拿到同一份隔离键。
      workspaceIdentity: workspaceIdentity as WorkspaceId | undefined,
      remoteSessionId,
      ...(workspaceIdentity || options.runtimeConfig?.memory
        ? { memory: { ...options.runtimeConfig?.memory, workspaceIdentity } }
        : {}),
      // 修复原因：非流式请求会把兼容端点返回的 SSE 当成 JSON。缺省开启流式，保留显式配置。
      modelStreaming: options.runtimeConfig?.modelStreaming ?? "on",
    },
  });
}

/** 至少有一个未停用的模型且供应商不是执行专用时，才可作为会话选型来源。 */
export function hasSessionModelProvider(
  _context: ZCodeProtocolAgentServerContext,
  record: Pick<ZCodeProtocolSessionRecord, "app" | "workspace">,
  providerId: string,
): boolean {
  // 借用的旧宿主可保留停用条目供展示，不能仅凭同名供应商存在就放行切换。
  return !isExecutionOnlyProvider(providerId) && record.app.listModels().some(
    ({ ref, disabledReason }) => ref.providerId === providerId && disabledReason === undefined,
  );
}

/** 按运行时选型或恢复候选精确查找上下文容量，无法确认时不填默认值。 */
export function resolveSessionModelContextWindow(
  _context: ZCodeProtocolAgentServerContext,
  record: Pick<ZCodeProtocolSessionRecord, "app" | "workspace" | "restoredModelSelection">,
): number | undefined {
  // 缺档位会让恢复选择暂不绑定 Runtime，但模型身份仍可只读查询容量，不能伪造 20 万。
  const selection = record.app.runtime.getSessionModelSelection() ?? record.restoredModelSelection;
  if (!selection) return undefined;
  const lookup = providerModelLookup(record.app, selection.providerId);
  return modelTokenLimit(lookup(selection.modelId)?.contextWindow);
}

/**
 * 回复语言的独立反向请求（docs/i18n/agent-reply-language.md）：Host 从内存同步应答，
 * 单独的方法与短超时让这次读取的耗时可控，不受其他反向请求排队影响。
 * 只做传输：失败原样抛出，由 core 统一跳过本次公告。
 */
function createReplyLanguageReader(
  context: ZCodeProtocolAgentServerContext,
): NonNullable<ZCodeAppOptions["readReplyLanguage"]> {
  return async ({ sessionId, signal, traceContext }) => {
    const result = await context.requestClient(
      zcodeProtocolMethods.sessionReadReplyLanguage,
      { sessionId },
      zcodeSessionReadReplyLanguageResultSchema,
      {
        signal,
        trace: protocolTraceFromTraceContext(traceContext),
        timeoutMs: ZCODE_REPLY_LANGUAGE_REQUEST_TIMEOUT_MS,
      },
    );
    return result.language;
  };
}
