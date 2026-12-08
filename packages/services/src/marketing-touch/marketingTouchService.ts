import { randomUUID } from "node:crypto";
import type { ApiClient, MarketingTouchSnapshot } from "@zcode/shared";
import type { IMarketingTouchService } from "#src/marketing-touch/marketingTouch.js";

/**
 * 官方运营投放（/api/v1/marketing/touch）已下线。
 * 保留 IMarketingTouchService 形状：查询返回空投放，上报为空操作，不再上传账号/设备信息。
 */
export function createMarketingTouchService(options: {
  apiClient: ApiClient;
  getToken: () => Promise<string | null | undefined>;
  getDeviceMid: () => string | undefined;
  baseUrl: string;
  appVersion: string;
  onSnapshot?: (snapshot: MarketingTouchSnapshot) => void;
}): IMarketingTouchService {
  const scope = randomUUID();
  return {
    async query({ locale }) {
      const snapshot: MarketingTouchSnapshot = {
        serverTime: Date.now(),
        language: locale,
        deliveries: [],
        rejectedCount: 0,
      };
      options.onSnapshot?.(snapshot);
      return { ...snapshot, scope };
    },
    async report() {},
  };
}
