import { useCallback } from "react";
import type { PluginStoreOrder } from "@zcode/shared";

/** 纯本地模式下不拉取远端商店排序配置。 */
export function usePluginStoreOrder(_enabled = true) {
  const refresh = useCallback(async (_forceRefresh = false) => {}, []);
  return { order: null as PluginStoreOrder | null, refresh };
}
