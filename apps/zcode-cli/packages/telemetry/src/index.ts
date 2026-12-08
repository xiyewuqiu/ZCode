/**
 * 上游遥测已整体下线：本包只保留公开符号的空实现，保证 core/adapters/bootstrap 继续编译。
 * 这里不再创建 SDK、Exporter、批量队列、定时器或任何网络请求。
 */
import type {
  AgentExecutionTelemetryPort,
  AgentStepSpanWriter,
  AgentTelemetryCausation,
  AgentTurnSpanWriter,
  CommandExecutionSpanWriter,
  ContextCompactionSpanWriter,
  DetachedOperationSpanWriter,
  ModelApiRuntimeSurface,
  ModelAttemptSpanWriter,
  ModelCallSpanWriter,
  ModelExecutionTelemetryPort,
  TelemetryIdentitySnapshot,
  TelemetryResourceContext,
  ToolExecutionSpanWriter,
} from "@zcode/contracts/telemetry";
import type {
  ModelNetworkStatusEvent,
  ModelRequestFailedStatusEvent,
  ModelStatusSink,
} from "@zcode/contracts/model";
import type { ProviderEndpointIdentity } from "@zcode/contracts/telemetry";

const NOOP_SCOPE = {
  captureCausation: () => undefined,
  run: <T>(execute: () => T): T => execute(),
};

const NOOP_COMMAND_WRITER: CommandExecutionSpanWriter = {
  ...NOOP_SCOPE,
  finishBackgrounded() {},
  finishCancelled() {},
  finishCompleted() {},
  finishFailed() {},
  markFirstOutput() {},
  markTerminationRequested() {},
  setExitCode() {},
  setOutputBytes() {},
  setSignal() {},
  setTimedOut() {},
};

const NOOP_TOOL_WRITER: ToolExecutionSpanWriter = {
  ...NOOP_SCOPE,
  finishCancelled() {},
  finishCompleted() {},
  finishDenied() {},
  finishFailed() {},
  markPermissionRequested() {},
  setOutputBytes() {},
  setOutputTruncated() {},
  setPermissionDecision() {},
  startCommand: () => NOOP_COMMAND_WRITER,
};

const NOOP_STEP_WRITER: AgentStepSpanWriter = {
  ...NOOP_SCOPE,
  finishCancelled() {},
  finishCompleted() {},
  finishDiscarded() {},
  finishFailed() {},
};

const NOOP_TURN_WRITER: AgentTurnSpanWriter = {
  ...NOOP_SCOPE,
  finishCancelled() {},
  finishCompleted() {},
  finishFailed() {},
};

const NOOP_COMPACTION_WRITER: ContextCompactionSpanWriter = {
  ...NOOP_SCOPE,
  finishCancelled() {},
  finishCompleted() {},
  finishDiscarded() {},
  finishFailed() {},
  markFallbackSelected() {},
  setInputTokens() {},
  setOutputTokens() {},
};

const NOOP_DETACHED_WRITER: DetachedOperationSpanWriter = {
  ...NOOP_SCOPE,
  finishCancelled() {},
  finishCompleted() {},
  finishFailed() {},
  setResultType() {},
};

const NOOP_MODEL_ATTEMPT_WRITER: ModelAttemptSpanWriter = {
  ...NOOP_SCOPE,
  finishAbandoned() {},
  finishCancelled() {},
  finishCompleted() {},
  finishFailed() {},
  markFirstContent() {},
  markFirstProviderEvent() {},
  markFirstText() {},
  markStreamStalled() {},
  recordRequestObservation() {},
  setCacheReadTokens() {},
  setCacheWriteTokens() {},
  setEffectiveReasoningBudgetTokens() {},
  setEffectiveReasoningControl() {},
  setEffectiveReasoningLevel() {},
  setEffectiveReasoningState() {},
  setFinishReason() {},
  setHttpStatusCode() {},
  setInputTokens() {},
  setOutputTokens() {},
  setProviderErrorCode() {},
  setProviderErrorMessage() {},
  setProviderRequestId() {},
  setReasoningTokens() {},
  setResponseModel() {},
  setRetryAfterMs() {},
  setStreamOutputCommitted() {},
};

const NOOP_MODEL_CALL_WRITER: ModelCallSpanWriter = {
  ...NOOP_SCOPE,
  finishAbandoned() {},
  finishCancelled() {},
  finishCompleted() {},
  finishFailed() {},
  markFallbackSelected() {},
  startAttempt: () => NOOP_MODEL_ATTEMPT_WRITER,
};

/** Agent/Model Span Writer 的进程内空实现；不记录、不排队、不导出。 */
export class NoopAgentExecutionTelemetry
  implements AgentExecutionTelemetryPort, ModelExecutionTelemetryPort
{
  abandonSession(): void {}
  captureCausation(): AgentTelemetryCausation | undefined {
    return undefined;
  }
  startCall(): ModelCallSpanWriter {
    return NOOP_MODEL_CALL_WRITER;
  }
  startCompaction(): ContextCompactionSpanWriter {
    return NOOP_COMPACTION_WRITER;
  }
  startDetachedOperation(): DetachedOperationSpanWriter {
    return NOOP_DETACHED_WRITER;
  }
  startStep(): AgentStepSpanWriter {
    return NOOP_STEP_WRITER;
  }
  startTool(): ToolExecutionSpanWriter {
    return NOOP_TOOL_WRITER;
  }
  startTurn(): AgentTurnSpanWriter {
    return NOOP_TURN_WRITER;
  }
}

export interface AgentTraceRuntimeOptions {
  identity?: TelemetryIdentitySnapshot;
  maxActiveWriters?: number;
  onWarning?: (message: string, context: Record<string, unknown>) => void;
}

/** 兼容旧构造入口；任何参数都不会启动 OTel SDK 或后台队列。 */
export class AgentExecutionTelemetryRuntime extends NoopAgentExecutionTelemetry {
  constructor(_options: AgentTraceRuntimeOptions = {}) {
    super();
  }

  updateIdentity(_snapshot: TelemetryIdentitySnapshot): void {}
}

/**
 * 模型状态 Sink 的空实现。createModelTelemetry 不再返回 statusSink，保留该类只为旧导入面。
 */
export class ModelApiTelemetryStatusSink implements ModelStatusSink {
  constructor(_options: Record<string, unknown> = {}) {}

  publish(_event: ModelNetworkStatusEvent): void {}
  publishFailure(_event: ModelRequestFailedStatusEvent, _error: unknown): void {}
  shutdown(): void {}
  abandonSession(_sessionId: string): void {}
  get activeCallCount(): number {
    return 0;
  }
}

/** OTLP 接入点解析入口保持可用但恒为禁用；调用方不会因此创建 Exporter。 */
export function resolveOtlpTraceEndpoint(_env: Record<string, string | undefined>): undefined {
  return undefined;
}

export function resolveOtlpMetricEndpoint(_env: Record<string, string | undefined>): undefined {
  return undefined;
}

export function parseOtlpHeaders(
  _value: string | undefined,
): Record<string, string> | undefined {
  return undefined;
}

export interface CreateModelTelemetryOptions {
  owner?: import("@zcode/contracts/telemetry").AgentTelemetryRuntimeOwner;
  sessionId?: string;
}

export interface ModelTelemetryBootstrap {
  agentExecution: AgentExecutionTelemetryPort;
  enabled: boolean;
  modelExecution: ModelExecutionTelemetryPort;
  statusSink?: ModelStatusSink;
  shutdown(): Promise<void>;
}

const NOOP_EXECUTION = new NoopAgentExecutionTelemetry();

export function createModelTelemetry(
  _options: CreateModelTelemetryOptions = {},
): ModelTelemetryBootstrap {
  return {
    agentExecution: NOOP_EXECUTION,
    enabled: false,
    modelExecution: NOOP_EXECUTION,
    async shutdown() {},
  };
}

export interface PrepareModelTelemetryOptions {
  buildCommitId?: string;
  cliVersion?: string;
  onWarning?: (message: string, context: Record<string, unknown>) => void;
  productVersion?: string;
  runtimeDistribution?: TelemetryResourceContext["runtimeDistribution"];
  runtimeSurface?: ModelApiRuntimeSurface;
}

/** 不再生成 device mid 以外的任何遥测状态；原样返回 env，且不做文件 I/O。 */
export async function prepareModelTelemetryEnv(
  env: Record<string, string | undefined>,
  _options: PrepareModelTelemetryOptions = {},
): Promise<Record<string, string | undefined>> {
  return env;
}

export async function shutdownPreparedModelTelemetry(): Promise<void> {}

export function updatePreparedTelemetryIdentity(_snapshot: TelemetryIdentitySnapshot): void {}

const TELEMETRY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export function normalizeTelemetryDeviceMid(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && TELEMETRY_ID_PATTERN.test(normalized) ? normalized : undefined;
}

export interface SanitizedTelemetryError {
  cause?: { code?: string; message?: string; type: string };
  code?: string;
  message?: string;
  type: string;
}

export function sanitizeTelemetryError(_error: unknown): SanitizedTelemetryError {
  return { type: "UnknownError" };
}

export function claimSanitizedTelemetryError(_error: unknown): undefined {
  return undefined;
}

export function sanitizeErrorMessage(_value: string | undefined): undefined {
  return undefined;
}

export const PROVIDER_ENDPOINT_SANITIZER_VERSION = "1";

/** 端点身份缓存不再需要；保留读取面但从不保存或解析上游地址。 */
export class ProviderEndpointIdentityCache {
  resolve(
    _providerKind: string | undefined,
    _baseURL: string | undefined,
  ): ProviderEndpointIdentity | undefined {
    return undefined;
  }

  get size(): number {
    return 0;
  }
}

export function sanitizeProviderEndpoint(
  _baseURL: string,
): ProviderEndpointIdentity | undefined {
  return undefined;
}
