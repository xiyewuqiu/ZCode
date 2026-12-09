export interface UiPluginRecommendationEntry {
  pluginId: string;
  surfaceId: string;
}

/** 离线/纯本地模式下不请求远端客户端配置。 */
export function useUiPluginRecommendations(_enabled: boolean) {
  return {
    recommendations: [] as readonly UiPluginRecommendationEntry[],
    loading: false,
  };
}
