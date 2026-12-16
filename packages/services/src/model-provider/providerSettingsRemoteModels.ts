import type { RemoteModelListingResult } from "./providerFacadeServices.js";

/**
 * 远程模型发现执行器：把「某 workspace 下某个供应商的远程模型列表」这个动作
 * 注入给 ProviderSettingsService，服务层不感知 Agent 通道与凭据解密细节。
 *
 * 与连接测试的执行器同构：设置页只负责给出 workspace 与 providerId，
 * 真正的 HTTP 探测（含明文凭据、baseUrl、供应商级代理策略）全部由 Agent 侧完成。
 */
interface RemoteModelDiscoveryInput {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly providerId: string;
}

export type RemoteModelDiscoveryExecutor = (input: RemoteModelDiscoveryInput) => Promise<{
  readonly endpoint: string;
  readonly models: ReadonlyArray<{ modelId: string; displayName?: string }>;
}>;

export function createProviderSettingsRemoteModelDiscovery(dependencies: {
  readonly listRemoteModels: RemoteModelDiscoveryExecutor;
}): (input: RemoteModelDiscoveryInput) => Promise<RemoteModelListingResult> {
  return async (input) => {
    try {
      const listing = await dependencies.listRemoteModels({
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        providerId: input.providerId,
      });
      return {
        success: true,
        endpoint: listing.endpoint,
        models: listing.models,
      };
    } catch (error) {
      // 只回消息不回堆栈：发现端点的失败通常来自凭据、地址或网络，
      // 堆栈对设置页用户没有信息量，反而会带出内部模块路径。
      return {
        success: false,
        error: { message: error instanceof Error ? error.message : String(error) },
      };
    }
  };
}
