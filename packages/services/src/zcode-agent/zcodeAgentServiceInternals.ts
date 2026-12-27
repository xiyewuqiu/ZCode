import {
  type CredentialCipher,
} from "@zcode/shared/credential-security";
import {
  getNetworkErrorCodes,
  isNetworkFailure,
} from "#src/providers/api/networkErrorClassifier.js";
import type { AppControlService } from "#src/app-control/contract.js";
import {
  type ChannelReplyHostRequest,
  type ChannelReplyResult,
} from "@zcode/shared";
import {
  type ZCodeTopicResourceReadParams,
  type ZCodeProtocolTrace,
  type ZCodePromptAttachment,
} from "@zcode/shared";
import {
  type ModelSelectionReadinessSource,
} from "./zcodeAgentServiceProviderReadiness.js";
import {
  type SubagentRuntimeConfig,
  resolveWorkspaceKey,
  ZCODE_MODEL_REASONING_SEPARATOR,
  type ZCodeAutomation,
  type ZCodeAutomationRun,
  type ZCodeWorkspaceUpdateContextRetrievalConfigParams,
  type DynamicWorkflowClientConfig,
  type DynamicWorkflowMode,
} from "@zcode/shared";
import {
  MAX_TRACKED_SESSION_EVENT_IDS,
} from "./zcodeAgentServiceCompatibility.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE } from "./zcodeAgent.js";
import type {
  ZCodeProtocolRequestId,
  ModelSelection,
  ZCodeSessionRuntimePreferencesScope,
  ZCodeSessionRuntimePreferencesResult,
} from "@zcode/shared";
import type {
  ZCodeAgentSessionTarget,
  ZCodeAgentSessionRuntimePreferencesRequest,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentConversationCommandParams,
} from "./zcodeAgent.js";
import { HOST_WORKTREE_COMMAND } from "./zcodeAgent.js";
import {
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeAgentProcessManagerOptions } from "./zcodeAgentProcessManager.js";
import {
  type ZCodeProtocolClient,
} from "./zcodeProtocolClient.js";
import {
  type BrowserAmbientContextExecutor,
} from "./zcodeAgentBrowserAmbientContext.js";
import {
  type CuaOperationWorkspaceTarget,
  type CuaOperationStateReporter,
} from "./cuaOperationTurnTracker.js";
import type { PipSessionEvent } from "@zcode/zcode-cua/pip-session";

export const logger: ReturnType<typeof createServiceLogger> = createServiceLogger("zcode-agent-service");
export const cuaOperationLogger: ReturnType<typeof createServiceLogger> = createServiceLogger("cua-operation-turn");
// 状态探测完成后释放闲置的 MCP 子进程；只作用于控制面，不回收会话进程。
export const MCP_STATUS_LANE_IDLE_TIMEOUT_MS = 5 * 60_000;
/**
 * 插件管理面 Agent 进程的空闲回收窗口。
 *
 * 该进程只为低频控制面能力存在（插件页、全局工作流载体），单进程实测约 216MB。
 * 过去没有 idleTimeoutMs，于是启动期一次 `resolveGlobalSavedWorkflowCarrier`
 * 回落就把它钉到应用退出。
 *
 * 取 10 分钟：插件页不是高频操作，用户打开时被触达就会重置计时；真闲置十分钟
 * 说明这一轮不需要它。回收后下次请求会自动重新拉起（实测约 1s），
 * 用 1s 冷启动换回 216MB 常驻是划算的。
 */
export const PLUGIN_CONTROL_LANE_IDLE_TIMEOUT_MS = 10 * 60_000;
// 官方 Claude marketplace 首次接入需要 clone/copy GitHub 仓库，30s 默认协议超时会杀掉健康 agent。
// 插件市场管理属于低频网络 I/O 操作，单独放宽超时，不影响普通会话消息的实时失败边界。
export const PLUGIN_MANAGEMENT_REQUEST_TIMEOUT_MS = 5 * 60_000;
/** 资源管理器每秒刷新；子进程映射是纯内存请求，超时就当本轮无映射，不能拖慢采样节拍。 */
export const CHILD_PROCESSES_REQUEST_TIMEOUT_MS = 800;
export const PLUGIN_OPERATION_CANCEL_REQUEST_TIMEOUT_MS = 5_000;
export const SESSION_COMPACT_REQUEST_TIMEOUT_MS = 5 * 60_000;

export interface PendingPermissionRequest {
  client: ZCodeProtocolClient;
  protocolRequestId: ZCodeProtocolRequestId;
}

export interface PendingSessionRuntimePreferencesRequest extends PendingPermissionRequest {
  workspace: ZCodeAgentWorkspaceTarget;
  request: ZCodeAgentSessionRuntimePreferencesRequest;
  timeout: ReturnType<typeof setTimeout>;
  workspaceKey: string;
}

export function formatModelSelectionForLog(ref: ModelSelection | undefined): string | null {
  if (!ref) {
    return null;
  }

  const base = `${ref.providerId}/${ref.modelId}`;
  const reasoningLevel = ref.options?.reasoningLevel;
  return reasoningLevel ? `${base}${ZCODE_MODEL_REASONING_SEPARATOR}${reasoningLevel}` : base;
}

export function sessionEventKey(params: ZCodeAgentSessionTarget): string {
  return `${resolveWorkspaceKey(params)}\u0000${params.sessionId}`;
}

export function rememberBoundedEventId(ids: Set<string>, order: string[], eventId: string): boolean {
  if (ids.has(eventId)) {
    return false;
  }
  ids.add(eventId);
  order.push(eventId);
  while (order.length > MAX_TRACKED_SESSION_EVENT_IDS) {
    const removed = order.shift();
    if (removed) {
      ids.delete(removed);
    }
  }
  return true;
}

export function permissionRequestKey(params: ZCodeAgentSessionTarget & { requestId: string }): string {
  return `${sessionEventKey(params)}\u0000${params.requestId}`;
}

export function userInputRequestKey(params: ZCodeAgentSessionTarget & { requestId: string }): string {
  return `${sessionEventKey(params)}\u0000${params.requestId}`;
}

export interface WaitingWorkspaceStartup {
  cancelled: boolean;
  lastLoggedRevision?: string;
  starting?: Promise<ZCodeProtocolClient>;
  workspace: ZCodeAgentWorkspaceTarget;
}

export interface ActiveWorkspaceClient {
  client: ZCodeProtocolClient;
  interactionPreferencesReady?: Promise<void>;
  /**
   * 只记录该进程生命周期内是否曾通过 provider/model 启动门禁。
   * 只读 topic 可以先启动 CLI，但不能因此让后续 create/command 绕过门禁。
   */
  modelExecutionEnabled: boolean;
  workspace: ZCodeAgentWorkspaceTarget;
  /**
   * 该 CLI 进程当前持有的动态工作流策略（launch.md「The user's choice」）。CLI 启动时缺省关闭，
   * 只在 workspace/updateDynamicWorkflowPolicy 成功后更新；重同步据此跳过没有变化的请求。
   */
  dynamicWorkflowPolicyMode: DynamicWorkflowMode;
}

/** 与 CLI V4SessionNotResidentError 同一 reasonCode 文本，手机按它识别「不在内存，跳过」。 */
export function sessionNotResidentError(sessionId: string): Error {
  return new Error(`session is not resident: ${sessionId} (proto.sessionNotResident)`);
}

export function createRuntimeUnavailableError(params: ZCodeAgentWorkspaceTarget): Error & {
  code: typeof ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE;
  workspaceKey: string;
} {
  const error = new Error("ZCode Agent runtime is not running.") as Error & {
    code: typeof ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE;
    workspaceKey: string;
  };
  error.code = ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE;
  error.workspaceKey = resolveWorkspaceKey(params);
  return error;
}

// 配置 GET 尚未发送模型请求；只恢复可证实的网络/服务暂时不可用，不能把认证或坏配置当成断网。
function isTemporaryVerificationConfigFailure(error: unknown): boolean {
  const failure = error as { status?: number; cause?: unknown } | null;
  // 200 只说明响应头成功；读取正文仍可能断流，必须继续检查结构化传输错误。
  if (typeof failure?.status === "number" && failure.status >= 400) {
    return failure.status === 408 || failure.status === 429 || failure.status >= 500;
  }
  if (isNetworkFailure(error)) return true;
  if (
    getNetworkErrorCodes(error).some((code) =>
      ["UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "EAI_AGAIN"].includes(
        code,
      ),
    )
  )
    return true;
  // 配置读取端口不接收用户 AbortSignal，这里的 AbortError 来自该 GET 的传输超时。
  return (
    failure?.cause instanceof Error && ["AbortError", "TimeoutError"].includes(failure.cause.name)
  );
}

/**
 * 配置读取失败要能在日志里定位，又不能写入异常原文：底层 ApiError 的 message 会夹带
 * 完整 URL、query 和远端响应正文。这里只保留类型、HTTP 状态和长度供排障归类。
 */
function describeVerificationConfigError(cause: unknown): {
  name: string;
  status?: number;
  messageLength?: number;
} {
  const error = cause instanceof Error ? cause : undefined;
  const status = (error as { status?: unknown } | undefined)?.status;
  return {
    name: error?.name ?? typeof cause,
    ...(typeof status === "number" ? { status } : {}),
    ...(error ? { messageLength: error.message.length } : {}),
  };
}

// 修复原因（2026-12-27）：状态工厂跨文件返回 options，声明输出应直接引用具名接口，避免泄漏私有基类型。
export interface CreateZCodeAgentServiceOptions extends Omit<
  ZCodeAgentProcessManagerOptions,
  "idleTimeoutMs"
> {
  /** 仅供 MCP 状态探测进程使用，不能把空闲回收传给 chat。 */
  mcpStatusIdleTimeoutMs?: number;
  /** 仅供插件管理面进程使用；同样与 chat 的空闲策略隔离。 */
  pluginControlIdleTimeoutMs?: number;
  /** Desktop Host 请求 Main 登记 Agent 已授权的精确本地视频路径。 */
  authorizeLocalMediaPreviewPath?: (path: string) => Promise<string>;
  modelSelectionReadinessSource?: ModelSelectionReadinessSource;
  prepareRuntimeWorkspace?: (workspace: ZCodeAgentWorkspaceTarget) => Promise<void>;
  /** 来自本次装配的服务集合；undefined 表示关停中或仍有调用在途。 */
  serviceIdleRevision?: () => number | undefined;
  readSubagentRuntimeConfig?: (workspace: {
    workspacePath: string;
    workspaceIdentity?: string;
  }) => Promise<SubagentRuntimeConfig>;
  /**
   * Agent 回复语言（同步、只读内存，null 为未设置），应答 CLI 的 session/readReplyLanguage。
   * 只有 Desktop Host 注入（值由 Main 持有并推送）；未注入的 Host（远端、Web）回答 null。
   */
  resolveReplyLanguage?: () => string | null;
  sessionRuntimePreferencesAuthority?: "local" | "external";
  prepareProjectExecution?: (
    projectId: string,
  ) => Promise<import("@zcode/shared").ProjectExecutionSnapshot>;
  prepareSessionCreation?: (
    target: Omit<ZCodeAgentSessionTarget, "sessionId"> & {
      sessionId?: string;
      projectId: string | null;
      creationCommand?: { clientId: string; commandId: string };
      additionalDirectories?: string[];
    },
  ) => Promise<{ sessionId: string; additionalDirectories: string[] }>;
  /** fork 提交后、ACK 返回前完成 Host 归属交接；duplicate 重放须幂等。 */
  prepareForkCreation?: (
    target: ZCodeAgentSessionTarget & { parentSessionId: string },
    assertCurrent: () => void,
  ) => Promise<void>;
  resolveSessionDirectories?: (target: ZCodeAgentSessionTarget) => Promise<string[]>;
  /**
   * 会话操作闸门（受管 worktree 删除租约，docs/git/worktree.md §8.3）：会话命令与冷订阅经它执行，
   * 会话 cwd 位于删除中的 worktree 时被拒绝。由受管 worktree 服务提供。
   */
  runSessionOperation?: <T>(
    target: ZCodeAgentSessionTarget,
    operation: () => Promise<T>,
  ) => Promise<T>;
  resolveSessionRuntimePreferences?: (
    scope: ZCodeSessionRuntimePreferencesScope,
  ) => Promise<ZCodeSessionRuntimePreferencesResult>;
  /** manual run 落库后由当前 host 直接派发；返回时 prompt 必须已被 session 接受。 */
  onAutomationManualRunRequested?: (params: {
    automation: ZCodeAutomation;
    run: ZCodeAutomationRun;
  }) => Promise<void>;
  /**
   * 动态工作流灰度快照。Host 是唯一裁决者：
   * 结果既作为 workspace 级事实下发给 CLI，也决定 session create/resume/v4 是否带
   * dynamicWorkflowEnabled。缺省不传（纯 CLI 装配）= 永远关闭，与 CLI 缺省一致。
   */
  resolveDynamicWorkflowClientConfig?: () => Promise<DynamicWorkflowClientConfig | undefined>;
  /**
   * 用户选择的读取点（launch.md「The user's choice」）：拥有设置权威的 Host 注入，每次使用时读取
   * 设置文件。desktop-attached remote Host 不注入，改用 desktop 推来的值（syncDynamicWorkflowUserMode）。
   */
  resolveDynamicWorkflowUserMode?: () => Promise<DynamicWorkflowMode | undefined>;
  /** 用户选择同步后交给装配层转发（Desktop Host 推给本窗口的远程 Host）；值取自本机设置。 */
  forwardDynamicWorkflowUserMode?: (mode: DynamicWorkflowMode | undefined) => void;
  /** 读取当前 Host 的语义向量 / Cross-Encoder Rerank 运行时配置，下发到工作区 CLI。 */
  resolveContextRetrievalConfig?: () => Promise<
    Omit<ZCodeWorkspaceUpdateContextRetrievalConfigParams, "workspace">
  >;
  /**
   * browser-use 执行桥：把 agent 的 interaction/browserExecute 反向请求转发到 main
   * （WebContentsView+CDP）。desktop host 装配时注入；缺省（纯 CLI/远控无 main）则
   * browser 命令返回 backend_unavailable，不影响其它功能。
   */
  browserControlExecutor?: BrowserAmbientContextExecutor;
  /** App 工具只在受信 Host 装配；handler 不接受模型自报权限。 */
  resolveAppControlService?: () => AppControlService | undefined;
  appControlSourceServerId?: string;
  channelReplyExecutor?: (request: ChannelReplyHostRequest) => Promise<ChannelReplyResult>;
  topicResourceExecutor?: (
    request: ZCodeTopicResourceReadParams &
      ZCodeAgentWorkspaceTarget & { trace?: ZCodeProtocolTrace },
    signal: AbortSignal,
  ) => Promise<ZCodePromptAttachment>;
  topicResourceValidator?: (
    request: ZCodeTopicResourceReadParams &
      ZCodeAgentWorkspaceTarget & { trace?: ZCodeProtocolTrace },
    signal: AbortSignal,
  ) => Promise<void>;
  /** 已连接的内置 CLI 复用宿主加解密，不直接访问桌面系统钥匙串。 */
  credentialCipherProvider?: CredentialCipher;
  /** desktop-local Host 注入；只消费已校验、已去重的 live session event。 */
  cuaOperationStateReporter?: CuaOperationStateReporter;
  onCuaPipSessionLifecycle?: (
    workspace: CuaOperationWorkspaceTarget,
    event: Exclude<PipSessionEvent, { kind: "focus-changed" }>,
  ) => void;
}

export function isHostWorktreeCommand(params: ZCodeAgentConversationCommandParams): boolean {
  return (params as { [HOST_WORKTREE_COMMAND]?: unknown })[HOST_WORKTREE_COMMAND] === true;
}

export function assertNoHostOnlyWorktreeFields(envelope: CommandEnvelope): void {
  const payload = (envelope.payload ?? {}) as Record<string, unknown>;
  const forbidden =
    envelope.type === "createSession"
      ? payload.cwd !== undefined || payload.worktreeCreation !== undefined
      : envelope.type === "forkAssistant" && payload.targetCwd !== undefined;
  if (forbidden) throw new Error("worktree.host-only-field");
}

export function sessionTargetOf(
  workspace: ZCodeAgentWorkspaceTarget,
  sessionId: string,
): ZCodeAgentSessionTarget {
  return {
    workspacePath: workspace.workspacePath,
    ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
    ...(workspace.remoteSessionId !== undefined ? { remoteSessionId: workspace.remoteSessionId } : {}),
    sessionId,
  };
}

/** 批量预检的单项错误码：取错误消息（如 session-data.identity-mismatch），读不到时记为不可用。 */
export function sessionDeletionErrorCode(error: unknown): string {
  return (error instanceof Error && error.message) || "session-data.unavailable";
}
