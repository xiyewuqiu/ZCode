import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type { HighspeedServiceTransport } from "./highspeedCardService.js";

export const HIGHSPEED_REQUEST_TIMEOUT_MS = 20_000;

/**
 * 官方加速推理网关（/api/v1/highspeed/draw|healthy）已下线。
 * 保留工厂签名与 HighspeedServiceTransport 形状：不建定时器、不读凭据、不发请求。
 */
export function createHighspeedHttpTransport(options: {
  drawUrl: string;
  healthyBaseUrl: string;
  drawHeaders: () => Promise<Record<string, string>>;
  healthyHeaders: () => Promise<Record<string, string>>;
  fetchImpl?: typeof fetch;
  logger: Pick<ServiceLogger, "warn">;
  requestTimeoutMs?: number;
}): HighspeedServiceTransport {
  void options;
  const reject = async (): Promise<never> => {
    throw new Error("Official highspeed gateway is disabled");
  };
  return {
    draw: reject,
    healthy: reject,
  };
}
