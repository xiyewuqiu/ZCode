import {
  normalizeUnknownError,
  stringifyUnknownValue,
  ZCODE_AGENT_PROVIDER_NOT_READY_CODE,
  type ZCodeError,
  type ZCodeProvider,
} from "@zcode/shared";
import { normalizeZCodeUiError } from "@/lib/zcodeUiError.js";

export const MODEL_CONFIG_MISSING_UI_ERROR_CODE = "model_config_missing";

export type ModelConfigMissingUiError = ZCodeError & {
  code: typeof MODEL_CONFIG_MISSING_UI_ERROR_CODE;
};

export function buildModelConfigMissingUiError(): ModelConfigMissingUiError {
  // provider_not_ready 是进程启动门禁的内部等待原因，直接展示会被当成
  // Agent 故障。草稿首页统一投影成已有 modelConfigMissing banner 的稳定 code。
  return {
    code: MODEL_CONFIG_MISSING_UI_ERROR_CODE,
    message: "No usable model provider is configured.",
  };
}

export function isProviderNotReadyError(error: unknown): boolean {
  return (
    normalizeUnknownError(error).code === ZCODE_AGENT_PROVIDER_NOT_READY_CODE
  );
}

interface WorkspacePrepareErrorContext {
  workspacePath: string;
  provider: ZCodeProvider;
  reason:
    | "mount"
    | "retry"
    | "first-send"
    | "select-provider"
    | "reload-session"
    | "sync-model-config";
  attempt: number;
  maxAttempts: number;
  taskId?: string;
  displayMessage?: string;
}

function buildWorkspacePrepareDetail(
  context: WorkspacePrepareErrorContext,
): string {
  return (
    `workspace=${context.workspacePath} ` +
    `provider=${context.provider} ` +
    `reason=${context.reason} ` +
    `attempt=${context.attempt}/${context.maxAttempts}`
  );
}

export function getChatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || String(error);
  }

  if (typeof error === "object" && error !== null && "message" in error) {
    const normalizedMessage = stringifyUnknownValue(error.message);
    if (normalizedMessage !== "undefined" && normalizedMessage.length > 0) {
      return normalizedMessage;
    }
  }

  return stringifyUnknownValue(error);
}

function buildDisplayErrorInput(
  error: unknown,
  displayMessage: string | undefined,
): unknown {
  if (!displayMessage) {
    return error;
  }

  const displayError = new Error(displayMessage) as Error &
    Record<string, unknown>;
  if (error instanceof Error) {
    displayError.name = error.name;
    displayError.stack = error.stack;
  }

  if (typeof error === "object" && error !== null) {
    const errorRecord = error as Record<string, unknown>;
    for (const key of [
      "code",
      "data",
      "detail",
      "details",
      "providerCode",
      "taskId",
      "traceId",
      "attribution",
    ] as const) {
      const value = errorRecord[key];
      if (value !== undefined) {
        displayError[key] = value;
      }
    }
  }

  return displayError;
}

export function buildWorkspacePrepareUiError(
  error: unknown,
  context: WorkspacePrepareErrorContext,
): ZCodeError & { detail?: string } {
  const normalizedError = normalizeZCodeUiError(
    buildDisplayErrorInput(error, context.displayMessage),
    {
      fallbackCode: "WORKSPACE_PREPARE_FAILED",
      taskId: context.taskId,
    },
  );
  if (normalizedError.detail) {
    return normalizedError;
  }

  return {
    ...normalizedError,
    detail: buildWorkspacePrepareDetail(context),
  };
}

export function buildCachedWorkspacePrepareUiError(
  message: string,
  cachedError: (ZCodeError & { detail?: string }) | null | undefined,
  context: WorkspacePrepareErrorContext,
): ZCodeError & { detail?: string } {
  if (cachedError?.message === message) {
    // Bugfix: workspaceInit 目前只缓存纯 message；页面返回命中 failed 短路时，
    // 必须复用上一轮 prepare 的结构化 code，否则模型配置缺失会重新显示 CLI 原文。
    return cachedError.detail
      ? cachedError
      : {
          ...cachedError,
          detail: buildWorkspacePrepareDetail(context),
        };
  }

  return buildWorkspacePrepareUiError(new Error(message), context);
}
