/**
 * 跨进程 E2E 的子进程驱动。
 *
 * 由 tests/mcp-oauth-cross-process.e2e.test.ts 用 tsx 以真实 OS 进程拉起:真实文件锁、
 * 真实凭据文件、真实网络请求都在子进程里发生,主进程只负责托管假服务器与断言。
 * 这正是线上事故形态——竞态发生在多个 CLI 进程之间,同进程测试盖不住。
 *
 * 协议:argv[2] 是 JSON 配置;结束向 stdout 打印一行 JSON 结果;失败 exit 1。
 */
import type { Logger } from "@zcode/contracts";
import { createSharedZCodeCredentialStore } from "../../src/auth/shared-credentials.js";
import { createMcpAdapter } from "../../src/mcp/index.js";
import { createMcpOAuthTokenProvider } from "../../src/mcp/oauth-provider.js";

interface DriverConfig {
  autoDrive?: boolean;
  credentialsPath: string;
  keyPrefix?: string;
  mcpUrl: string;
  mode: "refresh-race" | "authorize";
  secret: string;
  serverName?: string;
}

async function main(): Promise<void> {
  const config = JSON.parse(process.argv[2] ?? "{}") as DriverConfig;
  const credentialStore = createSharedZCodeCredentialStore({
    env: { ZCODE_CREDENTIAL_SECRET: config.secret },
    filePath: config.credentialsPath,
  });

  if (config.mode === "refresh-race") {
    // 直接驱动 Phase 1 provider:并发临期刷新的单飞语义不依赖 transport。
    const provider = createMcpOAuthTokenProvider({
      config: { type: "authorization_code", scope: "mcp:tools" },
      credentialStore,
      keyPrefix: config.keyPrefix ?? "",
      serverName: "cross-process",
      serverUrl: config.mcpUrl,
    });
    const token = await provider.token();
    process.stdout.write(JSON.stringify({ token }));
    return;
  }

  // authorize 模式:完整建连。leader 会走到 openAuthorizationUrl(autoDrive 时自动完成
  // 浏览器动作);follower 只会收到 onAuthorizationRequired,绝不能重复驱动授权 URL。
  const authorizationUrls: string[] = [];
  // 取证(2026-12-22,run 50959924834): 该用例在两个真实进程下 `registrations=2
  // authorizationRequests=2 tokenExchanges=2`,first 却以
  // `Server returned 401 after re-authentication` 失败。适配器只把 OAuth 决策写成
  // logger.info/warn,子进程 stderr 不带结构化上下文,CI 日志无法判断是谁在什么基线下
  // 重复注册。这里挂一个内存 logger 把关键事件按时间顺序收集起来,随结果一起回传主进程,
  // 断言值一处不改。trail 只用于诊断,不参与任何断言逻辑。
  const trail: string[] = [];
  const startedAt = Date.now();
  const record = (level: string, message: string, context?: Record<string, unknown>) => {
    if (!/oauth/i.test(message)) return;
    const event = typeof context?.event === "string" ? context.event : "-";
    const generation =
      typeof context?.publishedGeneration === "string"
        ? ` gen=${context.publishedGeneration}`
        : "";
    const status = typeof context?.status === "string" ? ` status=${context.status}` : "";
    trail.push(`${Date.now() - startedAt}ms ${level} ${event} ${message}${generation}${status}`);
  };
  const captureLogger: Logger = {
    debug: (message, context) => record("debug", message, context as Record<string, unknown>),
    error: (message, _error, context) =>
      record("error", message, context as Record<string, unknown>),
    info: (message, context) => record("info", message, context as Record<string, unknown>),
    warn: (message, context) => record("warn", message, context as Record<string, unknown>),
    child: () => captureLogger,
  };
  const adapter = createMcpAdapter({
    logger: captureLogger,
    mcpOAuth: {
      credentialStore,
      ...(config.autoDrive
        ? {
            openAuthorizationUrl: async ({ authorizationUrl }) => {
              authorizationUrls.push(authorizationUrl);
              const response = await fetch(authorizationUrl, { redirect: "manual" });
              const location = response.headers.get("location");
              if (location) await fetch(location);
            },
          }
        : {}),
      onAuthorizationRequired: () => undefined,
    },
  });
  try {
    const status = await adapter.connectServer(config.serverName ?? "cross-process", {
      type: "http",
      url: config.mcpUrl,
      oauth: { type: "authorization_code", scope: "mcp:tools" },
    });
    process.stdout.write(JSON.stringify({ authorizationUrls, status, trail }));
  } finally {
    await adapter.close();
  }
}

void main().then(
  () => undefined,
  (error: unknown) => {
    process.stderr.write(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  },
);
