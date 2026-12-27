import {
  createLocalRuntimeComposition,
  createLocalServices,
  disposeServiceResources,
  disposeServiceResourcesAndWait,
  getCredentialsFilePath,
  type ZCodeAgentCommandResolver,
} from "@zcode/services/node";
import { createServerCredentialCipher } from "@zcode/shared/credential-security";
import type { IChannel } from "@zcode/rpc";
import {
  parseServiceAuthorityMode,
  ZCODE_REMOTE_HTTP_PROXY_ENV_KEY,
  ZCODE_REMOTE_NO_PROXY_ENV_KEY,
  ZCODE_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
} from "@zcode/shared";

export interface CreateStdioServicesOptions {
  topicResourceRelayChannel?: () => IChannel;
  env?: Record<string, string | undefined>;
  zcodeBuiltinProviderConfigFilePath: string;
  zcodeAgentCommandResolver?: ZCodeAgentCommandResolver;
}

export interface RemoteAgentNetworkOptions {
  httpProxy?: string;
  noProxy?: string;
}

export function resolveRemoteAgentNetworkFromEnv(
  env: Record<string, string | undefined>,
): RemoteAgentNetworkOptions | undefined {
  if (env[ZCODE_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY]?.trim() !== "1") {
    return undefined;
  }
  return {
    httpProxy: env[ZCODE_REMOTE_HTTP_PROXY_ENV_KEY]?.trim() || undefined,
    noProxy: env[ZCODE_REMOTE_NO_PROXY_ENV_KEY]?.trim() || undefined,
  };
}

// 只有同一管道的启动参数对象代表同一组合；不能按配置路径或环境复用另一管道的反向频道。
const stdioHosts = new WeakMap<CreateStdioServicesOptions, ReturnType<typeof createStdioHost>>();

function createStdioHost(options: CreateStdioServicesOptions) {
  const runtime = createLocalRuntimeComposition({
    dispose: disposeServiceResources,
    disposeAndWait: disposeServiceResourcesAndWait,
  });
  const env = options.env ?? process.env;
  const authorityModeParseResult = parseServiceAuthorityMode(env);
  const { topicResourceRelayChannel, zcodeBuiltinProviderConfigFilePath, zcodeAgentCommandResolver } = options;
  const start = runtime.start(async () => {
    // stdio 没有本机 resident bridge，环境变量不能把独立执行端升格为桌面 owner。
    const mode = authorityModeParseResult.mode ?? "standalone-server";
    if (mode === "desktop-local") {
      throw new Error("Desktop-local execution requires the Desktop Host, not stdio");
    }
    const remoteAgentNetwork = resolveRemoteAgentNetworkFromEnv(env);
    const credentialCipherProvider = await createServerCredentialCipher({
      filePath: getCredentialsFilePath(),
      env,
    });
    // 工厂中途抛错时由组合根等待工厂自己的回收屏障，不能让入口提前退出或重复释放。
    return createLocalServices({
      credentialCipherProvider,
      zcodeBuiltinProviderConfigFilePath,
      topicResourceRelayChannel,
      serviceAuthorityMode: mode,
      zcodeAgentCommandResolver,
      remoteAgentNetwork,
    });
  }).then((services) => ({ authorityModeParseResult, services }));
  return { runtime, start };
}

export function createStdioServices(options: CreateStdioServicesOptions) {
  let host = stdioHosts.get(options);
  if (!host) {
    host = createStdioHost(options);
    stdioHosts.set(options, host);
  }
  // 退出由既有 stdio 入口排空集合；关闭后不得把缓存的成功结果交还给迟到启动。
  if (host.runtime.state === "ready" && !host.runtime.services) {
    return Promise.reject(new Error("fault.host.draining"));
  }
  return host.start;
}
