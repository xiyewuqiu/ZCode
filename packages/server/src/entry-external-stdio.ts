import { IZCodeAgentService } from "@zcode/services";
import {
  disposeServiceResourcesAndWait,
  getAppConfigDir,
  initializeApplicationStorage,
} from "@zcode/services/node";
import { ZCODE_VERSION, formatLogPrefix } from "@zcode/shared";
import {
  materializeBundledZCodeBuiltinProviderConfig,
  readBundledZCodeBuiltinProviderConfig,
} from "./bundledZCodeBuiltinProviderConfig.js";
import {
  createExternalApiServiceHandlers,
  resolveExternalApiAllowedWorkspaces,
} from "./external-api/handlers.js";
import { createExternalApiStdioServer } from "./external-api/stdio.js";
import { registerStdioProcessLifecycle } from "./stdio-lifecycle.js";
import { createStdioServices } from "./stdioServices.js";

// 外部 stdio API 的 stdout 只能承载协议帧；普通 console 输出统一重定向到 stderr。
const log = (...args: unknown[]) =>
  console.error(formatLogPrefix("zcode-server:external-api-stdio", process.pid), ...args);
const stderrConsoleLog = (...args: unknown[]) => console.error(...args);
console.log = stderrConsoleLog;
console.info = stderrConsoleLog;
console.warn = stderrConsoleLog;
console.debug = stderrConsoleLog;

if (process.argv.includes("--version")) {
  process.stdout.write(ZCODE_VERSION + "\n");
  process.exit(0);
}

async function main(): Promise<void> {
  const zcodeBuiltinProviderConfigFilePath = await materializeBundledZCodeBuiltinProviderConfig({
    environmentConfigRoot: getAppConfigDir(),
    content: readBundledZCodeBuiltinProviderConfig(),
  });
  await initializeApplicationStorage();
  const { services } = await createStdioServices({
    env: process.env,
    zcodeBuiltinProviderConfigFilePath,
  });
  const agentService = services.getOptional(IZCodeAgentService);
  if (!agentService) {
    throw new Error("IZCodeAgentService is unavailable in the external stdio server");
  }
  const handlers = createExternalApiServiceHandlers({
    service: agentService,
    allowedWorkspaces: resolveExternalApiAllowedWorkspaces(process.env),
  });
  const externalServer = createExternalApiStdioServer({
    input: process.stdin,
    output: process.stdout,
    handlers,
  });
  registerStdioProcessLifecycle({
    stdin: process.stdin,
    signalSource: process,
    log,
    stopRpc: () => {
      externalServer.dispose();
      return Promise.resolve();
    },
    dispose: () => disposeServiceResourcesAndWait(services),
    exit: (code) => process.exit(code),
  });
  log("external stdio API ready");
}

main().catch((error: unknown) => {
  log("fatal:", error);
  process.exit(1);
});
