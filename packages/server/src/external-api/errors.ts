import { EXTERNAL_API_ERROR_CODES } from "@zcode/shared";

/** handler 内可预期的协议级错误；dispatcher 会原样转成结构化 external-error。 */
export class ExternalApiRequestError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "ExternalApiRequestError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }

  static invalidRequest(message: string, details?: Record<string, unknown>): ExternalApiRequestError {
    return new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.invalidRequest, message, details);
  }

  static workspaceForbidden(workspacePath: string): ExternalApiRequestError {
    return new ExternalApiRequestError(
      EXTERNAL_API_ERROR_CODES.workspaceForbidden,
      `Workspace is not allowed for the external API: ${workspacePath}`,
      { workspacePath },
    );
  }
}
