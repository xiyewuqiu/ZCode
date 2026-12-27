/* eslint-disable max-lines -- HTTP、WebSocket 与静态资源路由集中注册，保持同一鉴权顺序。 */
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { resolveServerOsUser } from "@zcode/shared/node";
import * as nodePath from "node:path";
import { basename, extname, resolve } from "node:path";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WebSocket } from "ws";
import {
  DisposableStore,
  Emitter,
  Event,
  VSBuffer,
  SocketProtocol,
  ChannelServer,
  ChannelClient,
  LoggingChannelServer,
  type CancellationToken,
  type IChannel,
  type ISocket,
} from "@zcode/rpc";
import type { TopicResourcePeers } from "@zcode/services/node";
import { TOPIC_RESOURCE_RELAY_CHANNEL } from "@zcode/shared";
import {
  ServiceCollection,
  IZCodeAgentService,
  IBotsService,
  IProviderProvisioningTargetService,
} from "@zcode/services";
import {
  botProviders,
  formatLogPrefix,
  serverRemoteInfoOutputSchema,
  SERVER_REMOTE_PROTOCOL_VERSION,
  ZCODE_RPC_HOST_CAPABILITY_HEADER,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_VERSION,
  type BotProvider,
  type ServerRemoteInfo,
  type ServerRemoteWorkspaceInfo,
} from "@zcode/shared";
import {
  createZCodeAgentConnectionScope,
  SourceServerWorkspaceIdentityChannelServer,
  type SourceServerWorkspaceIdentityMapper,
} from "@zcode/services/node";
import { createHostCapabilityStore } from "./hostCapability.js";

function wrapWebSocket(ws: WebSocket): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  let closed = false;
  const receive = (raw: Buffer | ArrayBuffer | Buffer[]) => {
    // error 可能早于 close，且 ws 在 CLOSING 期间仍会交付缓冲帧。
    if (closed || ws.readyState !== ws.OPEN) return;
    const buf = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    try {
      onData.fire(VSBuffer.wrap(buf));
    } catch (error) {
      log("RPC frame rejected", error);
      terminate();
    }
  };
  const seal = () => {
    if (closed) return;
    closed = true;
    ws.off("message", receive);
    onData.dispose();
    onClose.fire();
    onClose.dispose();
  };
  const terminate = () => {
    seal();
    if (ws.readyState !== ws.CLOSED) ws.terminate();
  };
  ws.on("message", receive);
  ws.once("close", seal);
  ws.on("error", terminate);

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onClose.event,
    write(buffer: VSBuffer) {
      if (closed || ws.readyState !== ws.OPEN) return;
      try {
        ws.send(buffer.buffer, (error) => { if (error) terminate(); });
      } catch (error) {
        terminate();
        throw error;
      }
    },
    end() {
      seal();
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose: terminate,
  };
}

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("zcode-server:http", process.pid), ...args);

function resourceRelay(client: ChannelClient, mapper?: SourceServerWorkspaceIdentityMapper): IChannel {
  const channel = client.getChannel(TOPIC_RESOURCE_RELAY_CHANNEL);
  if (!mapper) return channel;
  // 反向请求属于这个 relay，Desktop 只认 stable identity，不能把 Source 内部 key 直接送回去。
  return {
    async call<T>(command: string, args?: unknown, token?: CancellationToken) {
      const result = await channel.call<T>(command, mapper.mapOutgoing(args), token);
      return mapper.mapIncoming(result);
    },
    listen<T>(event: string, args?: unknown) {
      return Event.map(channel.listen<T>(event, mapper.mapOutgoing(args)), (value) => mapper.mapIncoming(value));
    },
  };
}

function setupChannelServer(
  socket: ISocket,
  services: ServiceCollection,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  resources: DisposableStore,
  adoptScope: (scope: ReturnType<typeof createZCodeAgentConnectionScope>) => void,
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
) {
  const protocol = resources.add(new SocketProtocol(socket));
  // 所有频道和撤销钩子都装配后才发布 Initialize，失败不能留下半条可用连接。
  const rawServer = resources.add(new ChannelServer(protocol, "server", undefined, true));
  // 用日志中间件包装，统一记录所有 RPC 调用
  const loggedServer = new LoggingChannelServer(rawServer, log);
  const server = workspaceIdentityMapper
    ? new SourceServerWorkspaceIdentityChannelServer(loggedServer, workspaceIdentityMapper)
    : loggedServer;
  const agentService = services.getOptional(IZCodeAgentService);
  const peer = clientMode === "desktop-continuous" && resourcePeers
    ? resources.add(resourcePeers.attach(resourceRelay(resources.add(new ChannelClient(protocol)), workspaceIdentityMapper)))
    : undefined;
  const connectionScope = agentService
    ? createZCodeAgentConnectionScope(
        peer ? peer.wrapAgent(agentService) : agentService,
        {
          connectionId: `server-ws-${randomUUID()}`,
          clientMode,
          role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
        },
        // 资源代理逐连接创建，写归属必须绑定同一个底层执行服务。
        agentService,
      )
    : undefined;
  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    adoptScope(connectionScope);
    overrides.set(IZCodeAgentService.channelName, connectionScope.service);
  }
  // Provisioning 携带跨 Environment 凭据，只允许 Desktop trusted host 使用；普通 Web
  // remote/replayable 客户端即使知道频道名，也不能获得 target 写入接口。
  if (
    clientMode !== "desktop-continuous" &&
    services.getOptional(IProviderProvisioningTargetService)
  ) {
    overrides.set(IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
      },
    });
  }
  // 同一 Agent 也被 Task/Session 捕获，仅覆盖 Agent 频道不能保护这些转调。
  const scoped = connectionScope ? connectionScope.bindSourceChannels?.(server) : server;
  if (!scoped) throw new Error("fault.connection.closed");
  services.exposeOnChannelServer(scoped, overrides);
  rawServer.ready();
}

export interface HttpServerOptions {
  topicResourcePeers?: TopicResourcePeers;
  serverId?: string;
  virtualProjects?: boolean;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  name?: string;
  /** 仅允许回环地址；缺省 127.0.0.1，非回环值会让 createHttpServer 拒绝启动。 */
  host?: string;
  spaFallback?: boolean;
  staticRoot?: string;
  workspaces?: ServerRemoteWorkspaceInfo[];
}

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function resolveHttpServerId(options: HttpServerOptions = {}): string {
  return (
    options.serverId?.trim() || readTrimmedEnv("ZCODE_SERVER_ID") || hostname() || "zcode-server"
  );
}

function resolveServerWorkspaces(options: HttpServerOptions): ServerRemoteWorkspaceInfo[] {
  if (options.workspaces) {
    return options.workspaces;
  }
  const workspacePath = readTrimmedEnv("ZCODE_SERVER_WORKSPACE") || process.cwd();
  return [
    {
      path: workspacePath,
      label: basename(workspacePath) || workspacePath,
    },
  ];
}

function createServerInfo(options: HttpServerOptions): ServerRemoteInfo {
  return serverRemoteInfoOutputSchema.parse({
    serverId: resolveHttpServerId(options),
    ...(options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME")
      ? { name: options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME") }
      : {}),
    version: ZCODE_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    // 个人构建的 HTTP Server 只在本机回环地址监听，且不提供账号登录；wire 字段保留给
    // 远程连接协议做能力判断，但这里恒为 false。
    authRequired: false,
    workspaces: resolveServerWorkspaces(options),
    compatibility: ZCODE_COMPATIBILITY_MANIFEST,
    identity: { osUser: resolveServerOsUser(), hostname: hostname() },
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
      ...(options.virtualProjects ? { virtualProjects: true } : {}),
    },
  });
}

const staticMimeTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

// `/ws` 与 `/api` 是 RPC/接口保留路径。它们即使没有命中具体路由，也不能回落到
// index.html；否则客户端会把 HTML 当 JSON/WebSocket 响应解析。
function isReservedServerPath(pathname: string): boolean {
  return pathname === "/ws" || pathname.startsWith("/ws/") || pathname.startsWith("/api/");
}

function isStaticFallbackAllowed(pathname: string): boolean {
  return !isReservedServerPath(pathname);
}

// 个人构建不接账号认证，因此只能监听回环地址；非回环绑定必须 fail-closed，
// 避免把本机 RPC 和文件访问能力无认证暴露到局域网。
const LOOPBACK_HOST_NAMES = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOST_NAMES.has(host.trim().toLowerCase());
}

export function resolveListenHost(host: string | undefined): string {
  const listenHost = host?.trim() || "127.0.0.1";
  if (!isLoopbackHost(listenHost)) {
    throw new Error(
      `ZCode personal server only listens on loopback addresses; refusing non-loopback host: ${listenHost}`,
    );
  }
  return listenHost;
}

// 盘符路径（"Z:/x"、"Z:\x"、"Z:x"）在 Windows 的 path.resolve 下会被当作绝对/盘符相对
// 路径解析到另一块盘（含 subst 虚拟盘与映射的网络盘），一律拒绝，不做静态资源解析。
const DRIVE_QUALIFIED_PATH_PATTERN = /^[a-zA-Z]:/;

export function isPathDriveQualified(pathname: string): boolean {
  return DRIVE_QUALIFIED_PATH_PATTERN.test(pathname);
}

// pathApi 可注入便于跨平台测试。Windows 跨盘时 path.relative 返回的是绝对路径（如
// "Z:\marker.txt"），不以 ".." 开头，曾因此被误判为「在静态根内」导致越盘读取；
// relative 结果为绝对路径的一律视为越界，posix 语义不受影响。
export function isInsideDirectory(
  root: string,
  candidate: string,
  pathApi: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
): boolean {
  const diff = pathApi.relative(root, candidate);
  if (pathApi.isAbsolute(diff)) return false;
  return diff === "" || (!diff.startsWith("..") && !diff.includes(`..${pathApi.sep}`));
}

async function resolveStaticFile(
  staticRoot: string,
  pathname: string,
  spaFallback: boolean,
): Promise<string | null> {
  const root = resolve(staticRoot);
  const normalizedPathname = pathname === "/" ? "/index.html" : pathname;
  const relativePath = decodeURIComponent(normalizedPathname).replace(/^\/+/, "");
  // 盘符路径必须在 resolve 之前拦截（含 %3A 解码后的形式），否则 Windows 上会解析到
  // 静态根所在盘之外的路径；直接 404，也不进入 SPA fallback。
  if (isPathDriveQualified(relativePath)) {
    return null;
  }
  let candidate = resolve(root, relativePath);
  if (!isInsideDirectory(root, candidate)) {
    return null;
  }

  try {
    const candidateStat = await stat(candidate);
    if (candidateStat.isDirectory()) {
      candidate = resolve(candidate, "index.html");
      if (!isInsideDirectory(root, candidate)) {
        return null;
      }
      const indexStat = await stat(candidate);
      return indexStat.isFile() ? candidate : null;
    }
    if (candidateStat.isFile()) {
      return candidate;
    }
  } catch {
    // 静态资源未命中时再进入 SPA fallback，保留真实文件错误的 404 语义。
  }

  if (!spaFallback || !isStaticFallbackAllowed(pathname)) {
    return null;
  }
  const indexFile = resolve(root, "index.html");
  try {
    const indexStat = await stat(indexFile);
    return indexStat.isFile() ? indexFile : null;
  } catch {
    return null;
  }
}

function staticContentType(filePath: string): string {
  return staticMimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function createHttpServer(
  services: ServiceCollection,
  port = 3030,
  options: HttpServerOptions = {},
) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app });
  const hostCapabilities = createHostCapabilityStore();
  const listenHost = resolveListenHost(options.host);
  const attachments = new Set<ISocket>();
  const draining = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;

  function attach(ws: WebSocket, mode: "desktop-continuous" | "web-remote-replayable") {
    // upgrade 和 onOpen 之间也可能开始停服，不能让迟到的握手建立新作用域。
    if (closing || services.lifecycle !== "open" || ws.readyState !== ws.OPEN) {
      ws.terminate();
      return;
    }
    const socket = wrapWebSocket(ws);
    const resources = new DisposableStore();
    let scope: ReturnType<typeof createZCodeAgentConnectionScope> | undefined;
    const drain = (current: NonNullable<typeof scope>) => {
      // RPC 由 ServiceCollection 计数，但断线退订不走频道。它仍在碰 Agent，必须对同一
      // 集合的空闲探测可见；宿主已封新调用时也必须在当前栈撤权，不能被准入拒绝挡住。
      const cleanup = services.lifecycle === "open"
        ? services.runWhileOpen(() => current.dispose())
        : current.dispose();
      draining.add(cleanup);
      void cleanup.then(
        () => draining.delete(cleanup),
        (error) => {
          draining.delete(cleanup);
          log("RPC scope cleanup failed", error);
        },
      );
    };
    attachments.add(socket);
    socket.onClose(() => {
      if (!attachments.delete(socket)) return;
      try {
        if (scope) drain(scope);
      } finally {
        resources.dispose();
      }
    });
    try {
      setupChannelServer(socket, services, mode, resources, (created) => {
        if (!attachments.has(socket)) {
          drain(created);
          throw new Error("fault.connection.closed");
        }
        scope = created;
      }, options.workspaceIdentityMapper, options.topicResourcePeers);
    } catch (error) {
      socket.dispose();
      log("RPC setup failed", error);
    }
  }

  app.use("*", async (c, next) => {
    if (closing || services.lifecycle !== "open") return c.json({ error: "fault.host.draining" }, 503);
    await next();
  });

  app.get("/api/server-info", (c) => c.json(createServerInfo(options)));
  app.post("/api/rpc-host-capability", (c) => c.json(hostCapabilities.issue()));

  // 普通 `/ws` 永远是 terminal-client；浏览器/任意客户端设置旧 mode header
  // 都不能再把自己提升为 trusted host。
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        attach(ws.raw as WebSocket, "web-remote-replayable");
      },
    })),
  );

  const upgradeTrustedHostWebSocket = upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      attach(ws.raw as WebSocket, "desktop-continuous");
    },
  }));
  app.use("/ws/host", async (c, next) => {
    const capability = c.req.header(ZCODE_RPC_HOST_CAPABILITY_HEADER);
    if (!hostCapabilities.consume(capability)) {
      return c.json({ error: "Invalid or expired host capability" }, 401);
    }
    await next();
  });
  app.get("/ws/host", upgradeTrustedHostWebSocket);

  const handleBotCallback = async (c: Context) => {
    const provider = c.req.param("provider") as BotProvider;
    if (!botProviders.includes(provider)) {
      return c.json({ error: `Unsupported provider: ${provider}` }, 400);
    }
    if (provider !== "webhook") {
      return c.json({ error: `Provider ${provider} does not support HTTP callbacks.` }, 400);
    }
    const botsService = services.getOptional(IBotsService);
    if (!botsService) {
      return c.json({ error: "Bots service is not available." }, 503);
    }
    const rawBodyText = await c.req.text().catch(() => "");
    let rawBody: unknown = {};
    if (rawBodyText) {
      try {
        rawBody = JSON.parse(rawBodyText) as unknown;
      } catch {
        rawBody = { payload: rawBodyText };
      }
    }
    const webhookSecret = c.req.header("x-zcode-bot-secret");
    const botId = c.req.param("botId");
    // 请求体读取期间可能已经停服。Webhook 不经过 RPC 频道，业务执行仍须加入共享排空屏障。
    if (closing || services.lifecycle !== "open") return c.json({ error: "fault.host.draining" }, 503);
    const result = await services.runWhileOpen(() => botsService.handleProviderCallbackResponse(provider, {
      ...(typeof rawBody === "object" && rawBody !== null ? rawBody : { payload: rawBody }),
      rawBody: rawBodyText,
      ...(botId ? { botId } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
    }));
    const responseBody = result.responseBody ?? { ok: result.ok, replies: result.replies };
    if (result.status === 400) {
      return c.json(responseBody, 400);
    }
    if (result.status === 401) {
      return c.json(responseBody, 401);
    }
    if (result.status === 503) {
      // Bugfix：Bot 业务失败必须把可重试状态透传给 HTTP provider；返回 200 会让
      // webhook/网关误以为消息已消费，效果与提前提交 Telegram offset 相同。
      return c.json(responseBody, 503);
    }
    return c.json(responseBody, 200);
  };

  app.post("/api/bots/:provider", handleBotCallback);
  app.post("/api/bots/:provider/:botId", handleBotCallback);

  // Bug 原因：旧 `/api/connect-remote` + `/ws/remote/:id` 会在 Server 内另起临时 stdio
  // runtime，绕过 R3 的 Window Host → Source Server attachment 主链；两个入口必须一起不可达。

  if (options.staticRoot?.trim()) {
    const staticRoot = options.staticRoot.trim();
    app.get("*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const filePath = await resolveStaticFile(staticRoot, pathname, options.spaFallback ?? true);
      if (!filePath) {
        return c.notFound();
      }
      return c.body(await readFile(filePath), 200, {
        "Cache-Control": filePath.endsWith("index.html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
        "Content-Type": staticContentType(filePath),
      });
    });
  }

  const server = serve({ fetch: app.fetch, hostname: listenHost, port }, () => {
    const address = server.address();
    const listenPort = typeof address === "object" && address ? address.port : port;
    log(`http://${listenHost}:${listenPort}`);
  });

  injectWebSocket(server);

  // Node 的 close 不负责已升级的连接。先封住新请求并同步撤权，回调等真实退订和
  // socket 关闭；零个连接不代表 Agent 空闲，组合仍由传入 services 的宿主拥有。
  const listener: import("node:net").Server = server;
  const stopListening = listener.close.bind(listener);
  listener.close = (callback?: (error?: Error) => void) => {
    if (!closing) {
      // 撤权可能同步重入 close；先公布同一个屏障，再逐个关闭本发布点拥有的连接。
      // 修复原因（2026-12-27）：Promise.withResolvers 需要 ES2024 lib，服务端仍以 ES2022 为目标；
      // 用标准 Promise 捕获器保持同一关闭屏障，避免为兼容单个 API 提升整包编译库。
      let resolveFlight!: () => void;
      let rejectFlight!: (error: unknown) => void;
      const flight = new Promise<void>((resolve, reject) => {
        resolveFlight = resolve;
        rejectFlight = reject;
      });
      closing = flight;
      void flight.catch((error) => log("HTTP shutdown failed", error));
      const stopped = new Promise<void>((resolve, reject) => {
        stopListening((error?: Error) => error ? reject(error) : resolve());
      });
      const socketsClosed = new Promise<void>((resolve, reject) => {
        wss.close((error) => error ? reject(error) : resolve());
      });
      for (const socket of attachments) socket.dispose();
      // 握手已升级但尚未进入 onOpen 的连接也必须收回。
      for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.terminate();
      // 同一轮收集退订，避免它先于 socket 关闭失败、从 draining 摘除后被误报成功。
      void Promise.allSettled([stopped, socketsClosed, ...draining]).then((results) => {
        const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (errors.length) rejectFlight(new AggregateError(errors, "HTTP shutdown failed"));
        else resolveFlight();
      });
    }
    const closingPromise = closing;
    if (callback && closingPromise) void closingPromise.then(() => callback(), callback);
    return listener;
  };

  return server;
}
