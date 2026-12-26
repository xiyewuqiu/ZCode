import { randomBytes, timingSafeEqual } from "node:crypto";

export const EXTERNAL_API_AUTH_TOKEN_ENV = "ZCODE_EXTERNAL_API_TOKEN";

export interface ResolvedExternalApiAuthToken {
  token: string;
  /** true = 进程启动临时生成；入口只向 stderr 打印一次，不落盘。 */
  generated: boolean;
}

export function createExternalApiAuthToken(): string {
  return randomBytes(32).toString("base64url");
}

export function resolveExternalApiAuthToken(
  env: Record<string, string | undefined>,
): ResolvedExternalApiAuthToken {
  const configured = env[EXTERNAL_API_AUTH_TOKEN_ENV]?.trim();
  if (configured) return { token: configured, generated: false };
  return { token: createExternalApiAuthToken(), generated: true };
}

/** HTTP 外部 API 强制 Bearer token；使用恒定时间比较，避免按字符提前返回。 */
export function verifyExternalApiBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!expectedToken || typeof authorizationHeader !== "string") return false;
  const match = /^Bearer\s+(\S+)$/iu.exec(authorizationHeader.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1]!, "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}
