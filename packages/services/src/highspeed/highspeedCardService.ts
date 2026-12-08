import type {
  HighspeedCardUsage,
  HighspeedPrepareTurnParams,
  HighspeedPrepareTurnResult,
  HighspeedServiceSnapshot,
} from "@zcode/shared";
import type { IHighspeedCardService } from "#src/highspeed/highspeedCard.js";

export { createHighspeedHttpTransport } from "./highspeedHttpTransport.js";

export interface HighspeedServiceTransport {
  draw(
    request: import("@zcode/shared").HighspeedDrawRequest,
    headers?: Record<string, string>,
  ): Promise<import("@zcode/shared").HighspeedDrawResponse>;
  healthy(cardId: string, headers?: Record<string, string>): Promise<HighspeedCardUsage>;
}

export interface HighspeedInferenceAuth {
  accountScope?: string;
  ownerKey?: string;
  zcodeJwt: string;
  family: "zai" | "bigmodel";
  codingPlanAuthorization: string;
  targetType: "PERSONAL" | "TEAM";
  organizationId?: string;
  projectId?: string;
}

export interface HighspeedCardServiceOptions {
  transport: HighspeedServiceTransport;
  resolveHealthyIdentity?: () => Promise<{
    ownerKey: string;
    sessionScope: string;
    zcodeJwt: string;
  } | null>;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  resolveInferenceAuth?: () => Promise<HighspeedInferenceAuth>;
  inferenceMode?: "highspeed" | "session-default";
  resolveCodingPlanSupported?: () => Promise<boolean>;
  resolveModelCovered?: (providerId: string, modelId: string) => Promise<boolean>;
}

export type HighspeedServiceOptions = HighspeedCardServiceOptions;

/** 官方加速推理鉴权头已下线；保留导出但返回空头。 */
export function buildHighspeedCodingPlanAuthHeaders(_params: {
  zcodeJwt: string;
  codingPlanAuthorization: string;
  targetType: "PERSONAL" | "TEAM";
  organizationId?: string;
  projectId?: string;
}): Record<string, string> {
  return {};
}

/** 官方加速执行句柄已下线；调用方应回退普通推理。 */
export function buildHighspeedTurnExecution(_params: {
  card: import("@zcode/shared").HighspeedCardSnapshot;
  auth: HighspeedInferenceAuth;
  sessionSelection: import("@zcode/shared").ModelSelection;
}): import("@zcode/shared").HighspeedTurnExecution {
  throw new Error("Official highspeed execution is disabled");
}

/**
 * 官方加速推理（/api/v1/highspeed/ draw + 加速卡）已下线。
 * 保留 IHighspeedCardService 与构造签名：永远回退普通推理，不抽卡、不建定时器、不发请求。
 */
export class HighspeedCardService implements IHighspeedCardService {
  constructor(_options: HighspeedCardServiceOptions) {}

  async prepareTurn(_params: HighspeedPrepareTurnParams): Promise<HighspeedPrepareTurnResult> {
    return { kind: "fallback", reason: "no-coding-plan", nextDrawAt: null };
  }

  async getSnapshot(): Promise<HighspeedServiceSnapshot> {
    return { card: null, nextDrawAt: null, drawing: false };
  }

  async invalidateCard(_cardId: string): Promise<boolean> {
    return false;
  }

  async getCurrentOwnerKey(): Promise<string | null> {
    return null;
  }

  async healthy(_cardId: string, _ownerKey?: string): Promise<HighspeedCardUsage | null> {
    return null;
  }
}
