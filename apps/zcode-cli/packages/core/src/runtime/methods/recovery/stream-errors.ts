const START_PLAN_BUSY_PROVIDER_CODES = new Set(["3008", "3009", "3010"]);
export const START_PLAN_BUSY_AUTO_RETRY_EXHAUSTED_MESSAGE =
  "Start Plan is busy and automatic model stream recovery reached the maximum retry count.";
const TRANSIENT_ERROR_CODES = new Set([
  "model_request_timeout",
  "model_rate_limited",
  "model_server_error",
  "model_network_error",
  "MODEL_REQUEST_TIMEOUT",
  "MODEL_RATE_LIMITED",
  "MODEL_SERVER_ERROR",
  "MODEL_NETWORK_ERROR",
]);
const TRANSIENT_ERROR_REASONS = new Set([
  "stream_idle_timeout",
  "rate_limited",
  "server_error",
  "network_error",
  "timeout",
]);

export function isStartPlanBusyStreamRecoveryFailure(error: unknown): boolean {
  for (const record of walkErrorRecords(error)) {
    const context = asRecord(record.context);
    const providerCode =
      stringValue(record.providerCode) ??
      stringValue(context?.providerCode) ??
      stringValue(record.code) ??
      stringValue(context?.code);
    if (providerCode && START_PLAN_BUSY_PROVIDER_CODES.has(providerCode)) {
      return true;
    }
  }
  return false;
}

export function createStartPlanBusyAutoRetryExhaustedError(error: unknown): Error {
  const providerCode = findStartPlanBusyProviderCode(error) ?? "3010";
  const exhaustedError = new Error(START_PLAN_BUSY_AUTO_RETRY_EXHAUSTED_MESSAGE, {
    cause: error instanceof Error ? error : undefined,
  }) as Error & {
    code?: string;
    context?: Record<string, unknown>;
  };
  exhaustedError.name = "StartPlanBusyAutoRetryExhaustedError";
  exhaustedError.code = "model_rate_limited";
  exhaustedError.context = {
    providerCode,
    reason: "rate_limited",
    retryable: false,
    startPlanBusyAutoRetryExhausted: true,
  };
  return exhaustedError;
}

function findStartPlanBusyProviderCode(error: unknown): string | undefined {
  for (const record of walkErrorRecords(error)) {
    const context = asRecord(record.context);
    const candidates = [
      stringValue(record.providerCode),
      stringValue(context?.providerCode),
      stringValue(record.code),
      stringValue(context?.code),
    ].filter((code): code is string => code !== undefined);
    const providerCode = candidates.find((code) => START_PLAN_BUSY_PROVIDER_CODES.has(code));
    if (providerCode) {
      return providerCode;
    }
  }
  return undefined;
}

export function isRetryableStreamRecoveryFailure(error: unknown): boolean {
  let retryable = false;
  for (const record of walkErrorRecords(error)) {
    const context = asRecord(record.context);
    // 修复原因（2026-12-27）：外层网络错误或超时文案不能盖过原错误的明确拒绝，
    // 命中瞬时特征后仍须检查 cause 链上的 retryable 和 context.retryable。
    if (record.retryable === false || context?.retryable === false) return false;
    if (retryable) continue;
    const code = stringValue(record.code) ?? stringValue(context?.code);
    const reason = stringValue(record.reason) ?? stringValue(context?.reason);
    const message = stringValue(record.message);
    retryable =
      record.retryable === true ||
      context?.retryable === true ||
      (code !== undefined && TRANSIENT_ERROR_CODES.has(code)) ||
      (reason !== undefined && TRANSIENT_ERROR_REASONS.has(reason)) ||
      record.name === "ModelStreamIdleTimeoutError" ||
      (message !== undefined && isTransientMessage(message));
  }
  return retryable;
}

export function classifyStreamRecoveryFailure(
  error: unknown,
): "provider_timeout" | "provider_network_error" | "provider_stream_error" | "unknown" {
  for (const record of walkErrorRecords(error)) {
    const context = asRecord(record.context);
    const reason = stringValue(record.reason) ?? stringValue(context?.reason);
    const code = stringValue(record.code) ?? stringValue(context?.code);
    const name = stringValue(record.name);
    const message = stringValue(record.message);
    if (
      reason === "stream_idle_timeout" ||
      code === "model_request_timeout" ||
      code === "MODEL_REQUEST_TIMEOUT" ||
      name === "ModelStreamIdleTimeoutError" ||
      (message !== undefined && /\btimeout|timed out|stalled\b/i.test(message))
    ) {
      return "provider_timeout";
    }
    if (
      reason === "network_error" ||
      code === "model_network_error" ||
      code === "MODEL_NETWORK_ERROR" ||
      (message !== undefined && /\bECONNRESET|EPIPE|ETIMEDOUT\b/i.test(message))
    ) {
      return "provider_network_error";
    }
  }
  return error instanceof Error ? "provider_stream_error" : "unknown";
}

function isTransientMessage(message: string): boolean {
  return /\b(stream idle|stream stalled|timeout|timed out|ECONNRESET|EPIPE|ETIMEDOUT)\b/i.test(
    message,
  );
}

function* walkErrorRecords(error: unknown): Generator<Record<string, unknown>> {
  let current = error;
  const seen = new WeakSet<object>();
  for (let depth = 0; depth <= 6; depth += 1) {
    const record = asRecord(current);
    if (!record) return;
    if (seen.has(record)) return;
    seen.add(record);
    yield record;
    current = record.cause;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") return undefined;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
