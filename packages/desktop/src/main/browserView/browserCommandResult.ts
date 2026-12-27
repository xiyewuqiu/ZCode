import type { BrowserCommandResult, BrowserErrorCode } from "@zcode/shared";

export const BROWSER_COMMAND_ERROR_CODES = {
  backendUnavailable: "backend_unavailable",
  capabilityUnsupported: "capability_unsupported",
  duplicateRequestId: "duplicate_request_id",
  referenceNotFound: "ref_not_found",
  navigationBlocked: "navigation_blocked",
  timeout: "timeout",
  rendererUnreachable: "renderer_unreachable",
  cancelled: "cancelled",
  executionError: "execution_error",
} as const satisfies Record<string, BrowserErrorCode>;

type BrowserCommandError = NonNullable<BrowserCommandResult["error"]>;

export type BrowserCommandDone = (
  partial: Omit<BrowserCommandResult, "elapsedMs">,
) => BrowserCommandResult;

export function buildBrowserCommandError(
  code: BrowserErrorCode,
  message: string,
  sideEffect?: BrowserCommandError["sideEffect"],
): Omit<BrowserCommandResult, "elapsedMs"> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(sideEffect ? { sideEffect } : {}),
    },
  };
}

/** 构造 ref 未找到的结构化错误（提示先 snapshot）。 */
export function buildReferenceNotFoundResult(ref: string): Omit<BrowserCommandResult, "elapsedMs"> {
  return buildBrowserCommandError(
    BROWSER_COMMAND_ERROR_CODES.referenceNotFound,
    `ref ${ref} not found (take a fresh snapshot() first)`,
  );
}

/** 构造 execution_error 结构化结果的便捷函数。 */
export function buildExecutionErrorResult(
  message: string,
): Omit<BrowserCommandResult, "elapsedMs"> {
  return buildBrowserCommandError(BROWSER_COMMAND_ERROR_CODES.executionError, message);
}
