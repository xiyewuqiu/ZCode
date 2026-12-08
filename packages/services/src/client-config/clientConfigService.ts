import {
  clientConfigReadOptionsSchema,
  type ApiClient,
  type ClientConfigSnapshot,
  type ZCodeJwtTokenResolver,
} from "@zcode/shared";
import type { IClientConfigService } from "./clientConfig.js";

interface RequestContext {
  endpointOrigin: string;
  appVersion: string;
  platform: string;
}

/**
 * 官方远端公开配置（/api/v1/client/configs 的插件排序、推荐、动态工作流等）已下线。
 * 返回固定空快照：不请求网络、不缓存、不设置超时或失败重试。
 * 本地设置、插件目录与用户模型配置不依赖该快照。
 */
export function createClientConfigService(_dependencies: {
  apiClient: ApiClient;
  resolveRequestContext: () => RequestContext | Promise<RequestContext>;
  resolveZcodeJwtToken?: ZCodeJwtTokenResolver;
}): IClientConfigService {
  const emptySnapshot: ClientConfigSnapshot = {
    pluginStoreOrder: null,
    zsrcUrl: null,
    uiPluginRecommendations: [],
    draftModelMigration: null,
    codingPlanBoosterPack: { bigmodel: false, zai: false, zai_cn: false },
  };

  return {
    async getSnapshot(options = {}) {
      // 保留入参校验语义；非法 options 仍按原契约拒绝。
      clientConfigReadOptionsSchema.parse(options);
      return structuredClone(emptySnapshot);
    },
  };
}
