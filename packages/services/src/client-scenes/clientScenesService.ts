import type { ApiClient } from "@zcode/shared";
import type { ClientScenesResponse, IClientScenesService } from "./clientScenes.js";

/**
 * 官方 `/api/v1/client/scenes` 场景配置已下线；返回空场景列表，不再请求上游。
 */
export function createClientScenesService(_dependencies: { apiClient: ApiClient }): IClientScenesService {
  return {
    async list(): Promise<ClientScenesResponse> {
      return { code: 0, msg: "", data: [] };
    },
  };
}
