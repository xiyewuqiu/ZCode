import type { ZCodeBuiltinDownloadResult } from "@zcode/provider-node";
import type { ApiClient, ZCodeJwtTokenResolver } from "@zcode/shared";

export interface FetchZCodeBuiltinRemoteReleaseOptions {
  readonly apiClient: ApiClient;
  readonly endpointOrigin: string;
  readonly appVersion: string;
  readonly platform: string;
  readonly signal?: AbortSignal;
  readonly resolveZcodeJwtToken?: ZCodeJwtTokenResolver;
  readonly reuseUrl?: string;
}

const BUILTIN_REMOTE_DISABLED_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1_000;

/**
 * 官方 Built-in Provider 配置 CDN 刷新已下线：不请求 endpoint、CDN 或任何远端 Release，
 * 直接返回 missing，让宿主使用磁盘上的内置配置并停止远端刷新。
 */
export async function fetchZCodeBuiltinRemoteRelease(
  _options: FetchZCodeBuiltinRemoteReleaseOptions,
): Promise<ZCodeBuiltinDownloadResult> {
  return { kind: "missing", refreshIntervalMs: BUILTIN_REMOTE_DISABLED_REFRESH_INTERVAL_MS };
}
