import { z } from "zod";
import type { OffPeakTakeNumberAvailability } from "@zcode/shared";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import type { OffPeakCredentialSnapshot } from "./offPeakRuntimeModel.js";

/** 服务端准入态（两轴状态机的服务端轴）。 */
export const offPeakTicketStateSchema = z.enum([
  "queued",
  "ready",
  "active",
  "expired",
  "settled",
  "not_found",
]);
export type OffPeakTicketState = z.infer<typeof offPeakTicketStateSchema>;

export interface OffPeakTakeTicketResult {
  ticketId: string;
  state: OffPeakTicketState;
  position?: number;
  /** 下次轮询间隔（毫秒；服务端下发秒，此处已换算）。 */
  nextPollAfterMs?: number;
  registeredAt: number;
}

export interface OffPeakTicketStatusEntry {
  ticketId: string;
  state: OffPeakTicketState;
  position?: number;
  activeDeadline?: number;
}

export interface OffPeakBatchStatusResult {
  nextPollAfterMs?: number;
  tickets: OffPeakTicketStatusEntry[];
}

/** 类型化服务端错误：调用方按 bizCode 分流（3101 无资格 / 3103 取号超限 / 其余）。 */
export class OffPeakServerError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly bizCode?: number,
    readonly nextTakeAt?: number,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "OffPeakServerError";
  }
}

export interface OffPeakServerClientDeps {
  resolveOrigin: () => string | Promise<string>;
  resolveCredentials: () => Promise<OffPeakCredentialSnapshot>;
  fetchImpl?: typeof fetch;
  logger: ServiceLogger;
  resolveClientLanguage?: () => string | undefined;
}

export interface OffPeakServerClient {
  getTakeNumberAvailability(): Promise<OffPeakTakeNumberAvailability>;
  takeTicket(taskId: string): Promise<OffPeakTakeTicketResult>;
  batchStatus(ticketIds: string[]): Promise<OffPeakBatchStatusResult>;
  settle(ticketId: string): Promise<void>;
}

const OFF_PEAK_DISABLED = "Official Off-Peak gateway is disabled";

/**
 * 官方 Off-Peak 取号/状态/结算网关已下线：不读取凭据、不建定时器、不发任何 HTTP 请求。
 * 保留 OffPeakServerClient 形状，调用方收到明确错误后按不可用处理。
 */
export function createOffPeakServerClient(
  _deps: OffPeakServerClientDeps,
): OffPeakServerClient {
  const reject = async (): Promise<never> => {
    throw new OffPeakServerError(OFF_PEAK_DISABLED, 0);
  };
  return {
    getTakeNumberAvailability: reject,
    takeTicket: reject,
    batchStatus: async () => ({ tickets: [] }),
    settle: async () => {},
  };
}
