import { ZCODE_VERSION, formatLogPrefix, parseServiceAuthorityMode } from "@zcode/shared";
import { createExternalApiHostOptions } from "./external-api/handlers.js";
import { createExternalApiStdioServer } from "./external-api/stdio.js";
import { registerStdioProcessLifecycle } from "./stdio-lifecycle.js";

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
  // 不是 Desktop 下挂的 stdio relay，不能继承其能力。配置模块也会加载 services/node，
  // 所以宿主相关依赖必须全部放在日志重定向之后。
  const authority = parseServiceAuthorityMode(process.env);
  if (authority.invalidRawValue || (authority.mode && authority.mode !== "standalone-server")) {
    throw new Error("External stdio requires standalone-server authority");
  }
  const { IZCodeAgentService } = await import("@zcode/services");
  const { createZCodeAgentConnectionScope, disposeServiceResourcesAndWait, getAppConfigDir, initializeApplicationStorage } =
    await import("@zcode/services/node");
  const { createStdioServices } = await import("./stdioServices.js");
  const { materializeBundledZCodeBuiltinProviderConfig, readBundledZCodeBuiltinProviderConfig } =
    await import("./bundledZCodeBuiltinProviderConfig.js");
  const zcodeBuiltinProviderConfigFilePath = await materializeBundledZCodeBuiltinProviderConfig({
    environmentConfigRoot: getAppConfigDir(),
    content: readBundledZCodeBuiltinProviderConfig(),
  });
  await initializeApplicationStorage();
  const { services } = await createStdioServices({ env: process.env, zcodeBuiltinProviderConfigFilePath });
  let externalServer: ReturnType<typeof createExternalApiStdioServer>;
  try {
    const agentService = services.getOptional(IZCodeAgentService);
    if (!agentService) throw new Error("IZCodeAgentService is unavailable in the external stdio server");
    const binding = await createExternalApiHostOptions(
      agentService,
      (context, owner) => createZCodeAgentConnectionScope(agentService, context, agentService, owner),
    );
    externalServer = createExternalApiStdioServer({
      ...binding,
      input: process.stdin,
      output: process.stdout,
      onFatalError: () => {
        // 协议拒绝或 EPIPE 时父进程可能仍持有写端，交给唯一的退出清理链。
        if (!process.stdin.destroyed) process.stdin.destroy(new Error("External stdio transport failed"));
      },
    });
  } catch (error) {
    await disposeServiceResourcesAndWait(services);
    throw error;
  }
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
