import { IZCodeAgentService } from "@zcode/services";
import {
  createServerHostServices,
  createTopicResourcePeers,
  disposeServiceResourcesAndWait,
  getAppConfigDir,
} from "@zcode/services/node";
import { formatLogPrefix } from "@zcode/shared";
import {
  materializeBundledZCodeBuiltinProviderConfig,
  readBundledZCodeBuiltinProviderConfig,
} from "./bundledZCodeBuiltinProviderConfig.js";
import {
  EXTERNAL_API_AUTH_TOKEN_ENV,
  resolveExternalApiAuthToken,
} from "./external-api/auth.js";
import {
  createExternalApiServiceHandlers,
  resolveExternalApiAllowedWorkspaces,
} from "./external-api/handlers.js";
import {
  createExternalApiHttpServer,
  EXTERNAL_API_HTTP_HOST_ENV,
  EXTERNAL_API_HTTP_PORT_ENV,
  resolveExternalApiHttpPort,
  resolveExternalApiListenHost,
} from "./external-api/http.js";
import { resolveHttpServerId } from "./http.js";

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("zcode-server:external-api-http", process.pid), ...args);

async function main(): Promise<void> {
  // 先校验端口/回环绑定与 token，再初始化存储和 services：非回环绑定直接失败。
  const port = resolveExternalApiHttpPort(process.env[EXTERNAL_API_HTTP_PORT_ENV]);
  const host = resolveExternalApiListenHost(process.env[EXTERNAL_API_HTTP_HOST_ENV]);
  const auth = resolveExternalApiAuthToken(process.env);

  const zcodeBuiltinProviderConfigFilePath = await materializeBundledZCodeBuiltinProviderConfig({
    environmentConfigRoot: getAppConfigDir(),
    content: readBundledZCodeBuiltinProviderConfig(),
  });
  const topicResourcePeers = createTopicResourcePeers();
  const serverId = resolveHttpServerId();
  const { services } = await createServerHostServices({
    topicResourceRelayChannel: (request) => topicResourcePeers.getChannel(request),
    sourceServerId: serverId,
    zcodeBuiltinProviderConfigFilePath,
    // 外部 HTTP API 不启用账号登录；Provider Provisioning 写入入口保持关闭。
    providerProvisioningTargetEnabled: false,
  });

  const agentService = services.getOptional(IZCodeAgentService);
  if (!agentService) {
    throw new Error("IZCodeAgentService is unavailable in the external HTTP server");
  }
  const handlers = createExternalApiServiceHandlers({
    service: agentService,
    allowedWorkspaces: resolveExternalApiAllowedWorkspaces(process.env),
  });
  const externalServer = createExternalApiHttpServer({
    handlers,
    authToken: auth.token,
    host,
    port,
  });
  const address = await externalServer.listen();
  log(`external API listening on http://${address.host}:${address.port}`);
  if (auth.generated) {
    // 生成的临时 token 只写 stderr 一次，绝不进入 stdout/落盘。
    console.error(
      formatLogPrefix("zcode-server:external-api-http", process.pid),
      `generated bearer token (set ${EXTERNAL_API_AUTH_TOKEN_ENV} to override): ${auth.token}`,
    );
  }

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received, shutting down`);
    void externalServer
      .close()
      .catch((error: unknown) => {
        console.error(formatLogPrefix("zcode-server:external-api-http", process.pid), error);
      })
      .finally(() => {
        void disposeServiceResourcesAndWait(services).then(
          () => process.exit(0),
          (error: unknown) => {
            console.error(formatLogPrefix("zcode-server:external-api-http", process.pid), error);
            process.exit(1);
          },
        );
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

void main().catch((error: unknown) => {
  console.error("[zcode-server:external-api-http] startup failed", error);
  process.exitCode = 1;
});
