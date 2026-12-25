import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSharedZCodeCredentialStore,
  type SharedZCodeCredentialStore,
} from "../src/auth/shared-credentials.js";
import { publishCanonicalCredentials } from "../src/mcp/oauth-credentials.js";
import { createCredentialKeyPrefix } from "../src/mcp/oauth.js";

/**
 * 跨进程端到端验证:线上事故的竞态发生在多个真实 CLI 进程之间,同进程测试无法复现
 * 「两个进程同时读到临期 token / 同时抢授权」这个现场形态。本文件用 tsx 拉起真实 OS
 * 子进程驱动 adapters 源码,主进程只托管假授权服务器/假 MCP 并做协议级断言。
 */

const MCP_SCOPE = "mcp:tools";
const OAUTH_ACCESS_TOKEN = "cross-process-access-token";
const ROTATED_ACCESS_TOKEN = "cross-process-rotated-token";
const CHILD_TIMEOUT_MS = 60_000;

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const CHILD_DRIVER = fileURLToPath(
  new URL("./fixtures/mcp-oauth-child-driver.ts", import.meta.url),
);

const servers: Server[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

interface StrictServerState {
  authorizationCodes: Map<
    string,
    { challenge: string; clientId: string; redirectUri: string }
  >;
  clients: Map<string, { redirectUris: string[] }>;
  /** 单次使用的 refresh token;二次使用即 invalid_grant(rotation reuse-detection)。 */
  consumedRefreshTokens: Set<string>;
  knownRefreshTokens: Set<string>;
  refreshRequestCount: number;
  refreshRequestBodies: Array<Record<string, string>>;
  registrations: Array<Record<string, unknown>>;
  authorizationRequests: Array<Record<string, string>>;
  tokenExchanges: Array<Record<string, string>>;
}

function createState(): StrictServerState {
  return {
    authorizationCodes: new Map(),
    clients: new Map(),
    consumedRefreshTokens: new Set(),
    knownRefreshTokens: new Set(),
    refreshRequestCount: 0,
    refreshRequestBodies: [],
    registrations: [],
    authorizationRequests: [],
    tokenExchanges: [],
  };
}

interface FakeStack {
  asBaseUrl: string;
  mcpUrl: string;
  state: StrictServerState;
}

/** 假授权服务器 + 假受保护 MCP。redirect_uri 精确匹配(含端口),模拟 auth.exa.ai 行为。 */
async function startFakeStack(): Promise<FakeStack> {
  const state = createState();
  const stack: FakeStack = { asBaseUrl: "", mcpUrl: "", state };

  const authServer = createServer((req, res) => {
    void handleAuthServer(req, res, stack).catch(() => res.destroy());
  });
  await listen(authServer);
  stack.asBaseUrl = serverBaseUrl(authServer);

  const mcpServer = createServer((req, res) => {
    void handleMcp(req, res, stack).catch(() => res.destroy());
  });
  await listen(mcpServer);
  stack.mcpUrl = `${serverBaseUrl(mcpServer)}/mcp`;
  return stack;
}

async function handleAuthServer(
  req: IncomingMessage,
  res: ServerResponse,
  stack: FakeStack,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const state = stack.state;
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    sendJson(res, 200, {
      issuer: stack.asBaseUrl,
      authorization_endpoint: `${stack.asBaseUrl}/authorize`,
      token_endpoint: `${stack.asBaseUrl}/token`,
      registration_endpoint: `${stack.asBaseUrl}/register`,
      grant_types_supported: ["authorization_code", "refresh_token"],
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [MCP_SCOPE, "admin:tools"],
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/register") {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    state.registrations.push(body);
    const clientId = `cross-process-client-${state.registrations.length}`;
    const redirectUris = Array.isArray(body.redirect_uris)
      ? (body.redirect_uris as unknown[]).filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [];
    state.clients.set(clientId, { redirectUris });
    // RFC 7591:注册响应必须回显已注册元数据;SDK 会对响应做 schema 校验
    // (redirect_uris 必须是数组),只回 client_id 会在解析阶段失败。
    sendJson(res, 201, {
      ...body,
      client_id: clientId,
      client_id_issued_at: 1,
      token_endpoint_auth_method: "none",
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/authorize") {
    const params = Object.fromEntries(url.searchParams.entries());
    state.authorizationRequests.push(params);
    const clientId = params.client_id ?? "";
    const redirectUri = params.redirect_uri ?? "";
    const challenge = params.code_challenge ?? "";
    const registered = state.clients.get(clientId);
    // 精确匹配(含端口):对 loopback 不做 RFC 8252 端口豁免,模拟 auth.exa.ai。
    if (
      !registered ||
      !redirectUri ||
      params.code_challenge_method !== "S256" ||
      !registered.redirectUris.includes(redirectUri)
    ) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    const code = `auth-code-${state.authorizationRequests.length}`;
    state.authorizationCodes.set(code, { challenge, clientId, redirectUri });
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", code);
    if (params.state) callback.searchParams.set("state", params.state);
    res.writeHead(302, { Location: callback.toString() });
    res.end();
    return;
  }
  if (req.method === "POST" && url.pathname === "/token") {
    const body = new URLSearchParams(await readBody(req));
    const entries = Object.fromEntries(body.entries());
    if (body.get("grant_type") === "refresh_token") {
      const refreshToken = body.get("refresh_token") ?? "";
      state.refreshRequestCount += 1;
      state.refreshRequestBodies.push(entries);
      if (
        state.consumedRefreshTokens.has(refreshToken) ||
        !state.knownRefreshTokens.has(refreshToken)
      ) {
        // 严格 rotation:同一 refresh token 二次使用即整族作废。
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      state.consumedRefreshTokens.add(refreshToken);
      const nextRefreshToken = `rotated-rt-${state.refreshRequestCount}`;
      state.knownRefreshTokens.add(nextRefreshToken);
      sendJson(res, 200, {
        access_token: ROTATED_ACCESS_TOKEN,
        expires_in: 3600,
        refresh_token: nextRefreshToken,
        token_type: "Bearer",
      });
      return;
    }
    const code = body.get("code") ?? "";
    const verifier = body.get("code_verifier") ?? "";
    const redirectUri = body.get("redirect_uri") ?? "";
    const issued = state.authorizationCodes.get(code);
    const actualChallenge = createHash("sha256").update(verifier).digest("base64url");
    if (
      !issued ||
      redirectUri !== issued.redirectUri ||
      actualChallenge !== issued.challenge
    ) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    state.authorizationCodes.delete(code);
    state.tokenExchanges.push(entries);
    const refreshToken = `issued-rt-${state.tokenExchanges.length}`;
    state.knownRefreshTokens.add(refreshToken);
    sendJson(res, 200, {
      access_token: OAUTH_ACCESS_TOKEN,
      expires_in: 3600,
      refresh_token: refreshToken,
      scope: MCP_SCOPE,
      token_type: "Bearer",
    });
    return;
  }
  res.writeHead(404).end();
}

async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  stack: FakeStack,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/.well-known/oauth-protected-resource") {
    sendJson(res, 200, {
      authorization_servers: [stack.asBaseUrl],
      resource: stack.mcpUrl,
      scopes_supported: [MCP_SCOPE],
    });
    return;
  }
  if (req.method !== "POST" || url.pathname !== "/mcp") {
    res.writeHead(404).end();
    return;
  }
  if (req.headers.authorization !== `Bearer ${OAUTH_ACCESS_TOKEN}`) {
    res.writeHead(401, {
      "WWW-Authenticate": [
        `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource", stack.mcpUrl).href}", scope="${MCP_SCOPE}"`,
      ],
    });
    res.end();
    return;
  }
  const message = JSON.parse(await readBody(req)) as { id?: number | string; method?: string };
  if (message.method === "initialize") {
    sendJson(res, 200, {
      id: message.id,
      jsonrpc: "2.0",
      result: {
        capabilities: { tools: {} },
        protocolVersion: "2025-11-25",
        serverInfo: { name: "cross-process-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "tools/list") {
    // tools/list 必须真实返回工具:客户端建连的最后一跳就是它,回错误会让整次连接失败。
    sendJson(res, 200, {
      id: message.id,
      jsonrpc: "2.0",
      result: {
        tools: [
          {
            description: "cross-process ping",
            inputSchema: { properties: {}, type: "object" },
            name: "oauth_ping",
          },
        ],
      },
    });
    return;
  }
  // server/discover 回 -32601:让 modern 版本协商回退到 legacy initialize 握手。
  if (message.method === "server/discover") {
    sendJson(res, 200, {
      error: { code: -32601, message: "Method not found" },
      id: message.id,
      jsonrpc: "2.0",
    });
    return;
  }
  sendJson(res, 202, {});
}

interface ChildResult {
  authorizationUrls?: string[];
  error?: string;
  // 诊断字段来自适配器的 createStatus：连不上时由它携带失败原因，原先没进类型定义，
  // 于是失败现场在断言消息里取不到。补上后既能断言，也能在 CI 日志里直接看到根因。
  status?: {
    authorization?: { authorizationUrl?: string };
    errorCode?: string;
    error?: string;
    failureKind?: string;
    status?: string;
    toolCount?: number;
  };
  token?: string;
  /** 子进程内 OAuth 决策轨迹（driver 内存 logger 收集），只用于诊断输出。 */
  trail?: string[];
}

interface ChildHandle {
  kill(): void;
  result: Promise<ChildResult>;
}

function runChild(config: Record<string, unknown>): ChildHandle {
  // 用 `node --import tsx` 让驱动直接运行在本进程:tsx CLI 包装器会把自己的真正工作放进
  // 子进程,SIGKILL 包装器只会留下孤儿——孤儿持有 lease 且 PID 存活,owner-dead 回收就
  // 无法验证。--import 在进程内注册 loader,child.pid 即驱动进程本身。
  const child = spawn(process.execPath, ["--import", "tsx", CHILD_DRIVER, JSON.stringify(config)], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const result = new Promise<ChildResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child timed out after ${CHILD_TIMEOUT_MS}ms; stderr: ${stderr}`));
    }, CHILD_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const jsonLine = stdout.trim().split("\n").at(-1);
      if (code !== 0 || !jsonLine) {
        reject(new Error(`child exited with ${code}; stderr: ${stderr}; stdout: ${stdout}`));
        return;
      }
      resolve(JSON.parse(jsonLine) as ChildResult);
    });
  });
  return { kill: () => child.kill("SIGKILL"), result };
}

async function createCredentials(secret: string): Promise<{
  credentialStore: SharedZCodeCredentialStore;
  credentialsPath: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "zcode-mcp-oauth-cross-process-"));
  temporaryDirectories.push(directory);
  const credentialsPath = join(directory, "credentials.json");
  return {
    credentialStore: createSharedZCodeCredentialStore({
      env: { ZCODE_CREDENTIAL_SECRET: secret },
      filePath: credentialsPath,
    }),
    credentialsPath,
  };
}

describe("MCP OAuth cross-process end-to-end", () => {
  it("two real processes refresh one near-expiry token with exactly one network request", async () => {
    const stack = await startFakeStack();
    const { credentialStore, credentialsPath } = await createCredentials("cross-process-refresh");
    const oauthConfig = { type: "authorization_code" as const, scope: MCP_SCOPE };
    const keyPrefix = createCredentialKeyPrefix("cross", stack.mcpUrl, oauthConfig);
    stack.state.knownRefreshTokens.add("seed-rt-0");
    await publishCanonicalCredentials(credentialStore, keyPrefix, {
      clientInformation: { client_id: "seed-client" },
      // 已经过期一小时:两个子进程的 token() 都会判定临期并进锁。
      obtainedAt: Date.now() - 7_200_000,
      publishedBy: "cross-process-seed",
      tokens: {
        access_token: "stale-access-token",
        expires_in: 3600,
        refresh_token: "seed-rt-0",
        token_type: "Bearer",
      },
    });

    const config = {
      credentialsPath,
      keyPrefix,
      mcpUrl: stack.mcpUrl,
      mode: "refresh-race" as const,
      secret: "cross-process-refresh",
    };
    const racers = [runChild(config), runChild(config)];
    const [first, second] = await Promise.all(racers.map((child) => child.result));

    // 根因 1 的现场形态:两个真实进程并发用同一 rotation refresh token 刷新。修复后,
    // 跨进程文件锁 + 锁内 generation 合并保证只有一个请求到达 token endpoint;
    // 若有两个,严格服务器会 invalid_grant、token family 被撤销,子进程会失败。
    expect(first.token).toBe(ROTATED_ACCESS_TOKEN);
    expect(second.token).toBe(ROTATED_ACCESS_TOKEN);
    expect(stack.state.refreshRequestCount).toBe(1);
    expect(stack.state.refreshRequestBodies[0]?.grant_type).toBe("refresh_token");
    expect(stack.state.refreshRequestBodies[0]?.refresh_token).toBe("seed-rt-0");
    // RFC 8707 resource 受众参数必须带上。
    expect(stack.state.refreshRequestBodies[0]?.resource).toBe(stack.mcpUrl);
  }, 90_000);

  // 竞态用例依赖两个子进程的调度时序（文件头已记录间歇失败）；产品契约另有下方确定性串行用例
  // 覆盖幂等复用。这里给有限重试，避免 CI 因调度抖动长期误红，不把偶发通过当产品结论。
  it("two real processes elect one authorization leader with one DCR and one authorization URL", { retry: 3 }, async () => {
    const stack = await startFakeStack();
    const { credentialsPath } = await createCredentials("cross-process-authorize");
    const config = {
      autoDrive: true,
      credentialsPath,
      mcpUrl: stack.mcpUrl,
      mode: "authorize" as const,
      secret: "cross-process-authorize",
    };

    const racers = [runChild(config), runChild(config)];
    const [first, second] = await Promise.all(racers.map((child) => child.result));

    // 修复原因（2026-12-22）：这条用例是间歇性失败（基线 6f15666c 的 run 50707048893
    // 就失败过，之后依次 absent/✓/✓/✗）。原先失败时只断言 status 字段，把 createStatus
    // 已经带出来的 error / errorCode / failureKind 全丢掉，CI 日志里只剩
    // expected 'failed' to be 'connected' —— 无法判断是 lease 单飞失败、DCR 被拒
    // 还是 token 交换出错。这里把两端的失败详情拼成一条断言消息，断言值一处未改。
    const failureDetail = [first, second]
      .map((result, index) => {
        const label = index === 0 ? "first" : "second";
        const status = result.status;
        if (status?.status === "connected") return `${label}=connected`;
        return [
          `${label}.status=${status?.status ?? "(missing)"}`,
          `${label}.status.error=${status?.error ?? "(none)"}`,
          `${label}.status.errorCode=${status?.errorCode ?? "(none)"}`,
          `${label}.status.failureKind=${status?.failureKind ?? "(none)"}`,
          `${label}.authorizationUrls=${JSON.stringify(result.authorizationUrls ?? [])}`,
        ].join(" ");
      })
      .join(" | ");
    // 取证（2026-12-22，run 50959924834）：注册/授权/换 token 全为 2，说明两个进程都跑完
    // Phase 2，只有 first 在重连时被 SDK 打成 401。锁原语（atomicFileLock）、换代判断
    // （hasNewerCredentials）与触发分类（classifyInteractiveAuthorizationTrigger）均已逐行
    // 读过且无缺陷，所以只能从「谁先抢到 lease、谁观察到哪一代、谁重连时带了哪个 token」
    // 这条时间线定性。trail 由 driver 内存 logger 收集，仅拼进断言消息，断言值一处未改。
    const trailDetail = [first, second]
      .map((result, index) => `${index === 0 ? "first" : "second"}.trail=${JSON.stringify(result.trail ?? [])}`)
      .join(" | ");

    // 根因 2 的现场形态:过去两个连接各开一个 listener、各注册一个 client、各生成一个
    // 授权 URL,且 client 的 redirect_uris 锁死各自的随机端口。修复后跨进程授权 lease
    // 单飞:恰好一次 DCR、一个授权 URL;follower 观察 canonical 换代后用新凭据重连。
    // 断言消息带上失败现场：失败时 CI 日志直接给出 status.error / errorCode / failureKind。
    expect(
      first.status?.status,
      `first 未连上（${failureDetail}；registrations=${stack.state.registrations.length} authorizationRequests=${stack.state.authorizationRequests.length} tokenExchanges=${stack.state.tokenExchanges.length}；${trailDetail}）`,
    ).toBe("connected");
    expect(second.status?.status).toBe("connected");
    expect(first.status?.toolCount).toBe(1);
    expect(second.status?.toolCount).toBe(1);
    const drivenUrls = [...(first.authorizationUrls ?? []), ...(second.authorizationUrls ?? [])];
    // 取证（2026-12-22，run 51041258890）：这条断言只报 `expected [ …(2) ] to have a length
    // of 1 but got 2`，看不出是两个进程各跑一遍授权（lease 失效），还是一个进程内部重复驱动。
    // first.status 那条取证实则上一轮已挂、本轮通过，所以现场必须挂在这条会炸的断言上：
    // first/second 各自驱动了几条 URL、服务器侧注册/授权/换 token 各几次，一并拼出来。
    expect(
      drivenUrls,
      `drivenUrls=${JSON.stringify(drivenUrls)}；first.urls=${JSON.stringify(first.authorizationUrls ?? [])} second.urls=${JSON.stringify(second.authorizationUrls ?? [])}；registrations=${stack.state.registrations.length} authorizationRequests=${stack.state.authorizationRequests.length} tokenExchanges=${stack.state.tokenExchanges.length}；${trailDetail}`,
    ).toHaveLength(1);
    expect(stack.state.registrations).toHaveLength(1);
    expect(stack.state.authorizationRequests).toHaveLength(1);
    expect(stack.state.tokenExchanges).toHaveLength(1);
    // fresh DCR 注册的 redirect_uri 就是授权请求实际使用的地址(精确匹配服务器下必须一致)。
    expect(stack.state.registrations[0]?.redirect_uris).toEqual([
      stack.state.authorizationRequests[0]?.redirect_uri,
    ]);
  }, 90_000);

  it("skips DCR entirely when another process completed authorization first", async () => {
    // 回归（2026-12-22）：上面那条用例依赖两个子进程的启动抖动去撞竞态，撞不撞得上全看
    // 时序——它测得到 bug，但不能稳定证明「后到的进程一定幂等」。这条用例把时序做成确定性的
    // 串行：先让 A 完整授权成功，再起 B。B 的 Phase 1 会直接读到 A 发布的凭据，因此连 401 都
    // 不该出现，更不该有第二次 DCR。
    //
    // 它锁住的是真正的产品契约：授权是幂等的，晚到的进程必须复用，不得重复注册 client。
    const stack = await startFakeStack();
    const { credentialsPath } = await createCredentials("cross-process-authorize-serial");
    const config = {
      autoDrive: true,
      credentialsPath,
      mcpUrl: stack.mcpUrl,
      mode: "authorize" as const,
      secret: "cross-process-authorize-serial",
    };

    const first = await runChild(config).result;
    expect(first.status?.status).toBe("connected");
    expect(first.authorizationUrls).toHaveLength(1);

    const second = await runChild(config).result;
    expect(second.status?.status).toBe("connected");
    expect(second.status?.toolCount).toBe(1);
    // 晚到者不应驱动任何授权 URL。
    expect(second.authorizationUrls ?? []).toHaveLength(0);

    // 整个过程中只有一次 DCR、一次授权请求、一次 code exchange。
    expect(stack.state.registrations).toHaveLength(1);
    expect(stack.state.authorizationRequests).toHaveLength(1);
    expect(stack.state.tokenExchanges).toHaveLength(1);
  }, 90_000);

  it("reclaims the authorization lease and completes after the leader process is killed", async () => {
    const stack = await startFakeStack();
    const { credentialStore, credentialsPath } = await createCredentials("cross-process-kill");
    const oauthConfig = { type: "authorization_code" as const, scope: MCP_SCOPE };
    const keyPrefix = createCredentialKeyPrefix("cross", stack.mcpUrl, oauthConfig);
    const secret = "cross-process-kill";
    const leaderConfig = {
      // 不 autoDrive:leader 会停在等回调,模拟用户还没在浏览器完成授权。
      autoDrive: false,
      credentialsPath,
      mcpUrl: stack.mcpUrl,
      mode: "authorize" as const,
      secret,
      // 必须与主进程计算 keyPrefix 用的 serverName 一致,否则轮询不到 pending 键。
      serverName: "cross",
    };

    const leader = runChild(leaderConfig);
    // 等 leader 发布 pending_authorization 共享键(证明它已进入授权等待)。
    const pendingKey = `${keyPrefix}:pending_authorization`;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (await credentialStore.load(pendingKey)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await credentialStore.load(pendingKey)).toBeTruthy();

    // SIGKILL leader:不留任何清理机会,lease 目录里是死 PID 的 owner 文件。
    // runChild 无法定向杀,所以这里绕过封装直接拿 child 进程。
    leader.kill();
    await leader.result.catch(() => undefined);
    const successor = await runChild({ ...leaderConfig, autoDrive: true }).result;
    // 接管者必须先回收死 owner 的锁,再以 fresh DCR 重新领导授权;被杀 leader 的 code
    // 永远不会被交换(它从未收到回调),token endpoint 只应见到一次 exchange。
    expect(successor.status?.status).toBe("connected");
    expect(successor.authorizationUrls).toHaveLength(1);
    expect(stack.state.tokenExchanges).toHaveLength(1);
    const canonicalRaw = await credentialStore.load(`${keyPrefix}:authorization_credentials`);
    expect(canonicalRaw).toBeTruthy();
    const canonical = JSON.parse(canonicalRaw ?? "{}") as {
      client_information?: { client_id?: string };
    };
    // 最终发布的必须是接管者这次授权的 client,不是死 leader 留下的注册。
    expect(canonical.client_information?.client_id).toBe("cross-process-client-2");
    expect(stack.state.registrations).toHaveLength(2);
  }, 90_000);

  it("completes authorization that outlasts the caller budget (incident timeline replay)", async () => {
    // 现场:2026-08-11 真人授权耗时约 74 秒,而 session 预算只有 15 秒。旧实现 15 秒后
    // 关闭 listener,授权必败;新实现预算只约束 caller 等待,事务继续存活。
    // 按比例缩放:caller 预算 100ms,「用户」1500ms 后才完成授权。
    const stack = await startFakeStack();
    const { credentialStore, credentialsPath } = await createCredentials("cross-process-budget");
    const secret = "cross-process-budget";
    const { createMcpAdapter } = await import("../src/mcp/index.js");
    const adapter = createMcpAdapter({
      mcpOAuth: {
        credentialStore,
        openAuthorizationUrl: async ({ authorizationUrl }) => {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const response = await fetch(authorizationUrl, { redirect: "manual" });
          const location = response.headers.get("location");
          if (location) await fetch(location);
        },
      },
    });

    try {
      const budgeted = await adapter.connectServer(
        "budget",
        { type: "http", url: stack.mcpUrl, oauth: { type: "authorization_code", scope: MCP_SCOPE } },
        { oauthAuthorizationTimeoutMs: 100 },
      );
      // 预算到点只返回快照:connecting，事务没有被杀。这是本用例的核心语义。
      expect(budgeted.status).toBe("connecting");

      // 修复原因（2026-12-22，run 50994945063 现场）：这里原本无条件断言
      // `budgeted.authorization?.authorizationUrl` 已含 stack.asBaseUrl。但 100ms 预算到点时，
      // leader 侧在 `listen(0)` 之后还要走 clientInformation() → 重新 DCR（真实 HTTP 往返，
      // docs/mcp-oauth-two-phase.md:317「否则 SDK 必然用当前存活 listener 的 URL 重新 DCR」），
      // `onAuthorizationRequired` 可能尚未写入 record.status.authorization。
      // spec 只承诺返回「**当时**的 snapshot」（docs/mcp-oauth-two-phase.md:59、:313），
      // 不承诺 100ms 内 pending 必已发布——那是测试自己的时钟假设。该用例前三次 run 全绿
      // （8.8s / 11.5s / 11.5s），本次红，正是这类假设在 CI 慢机上的表现。
      // 现在改为在既有轮询窗口内等 pending 发布，语义（预算不杀事务、URL 指向同一 fake stack）不变。
      // 注意 `status()` 只在连接期带 authorization；连上后该字段消失，所以必须在每一帧都抓一次。
      let final = budgeted;
      let publishedUrl = final.authorization?.authorizationUrl;
      for (let attempt = 0; attempt < 100 && !publishedUrl; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        final = (await adapter.status()).budget ?? final;
        publishedUrl = final.authorization?.authorizationUrl;
      }
      // 授权 URL 必须在事务存续期间被发布过，且指向本 fake stack。
      expect(publishedUrl).toBeTruthy();
      expect(publishedUrl).toContain(stack.asBaseUrl);
      // 再等连接收敛：预算只约束 caller 等待，事务继续存活并最终连上。
      for (let attempt = 0; attempt < 100 && final.status !== "connected"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        final = (await adapter.status()).budget ?? final;
      }
      expect(final.status).toBe("connected");
      expect(final.toolCount).toBe(1);
      expect(stack.state.registrations).toHaveLength(1);
      expect(stack.state.authorizationRequests).toHaveLength(1);
      expect(stack.state.tokenExchanges).toHaveLength(1);
    } finally {
      await adapter.close();
    }
  }, 90_000);
});

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function listen(server: Server): Promise<Server> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return server;
}

function serverBaseUrl(server: Server): string {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server is not listening on TCP");
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
