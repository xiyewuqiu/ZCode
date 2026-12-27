import { randomUUID, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { resolveServerOsUser } from "@zcode/shared/node";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import type { WebSocket, WebSocketServer } from "ws";
import {
  Emitter,
  Event,
  VSBuffer,
  SocketProtocol,
  ChannelServer,
  ChannelClient,
  LoggingChannelServer,
  type ISocket,
  type IChannel,
  type CancellationToken,
} from "@zcode/rpc";
import {
  IManagedWorktreeInventoryService,
  IManagedWorktreeService,
  IProviderProvisioningTargetService,
  IZCodeAgentService,
  type ServiceCollection,
  type ZCodeAgentV4ClientMode,
} from "@zcode/services";
import {
  createServiceLogger,
  createZCodeAgentConnectionScope,
  type TopicResourcePeers,
  SourceServerWorkspaceIdentityChannelServer,
  type SourceServerWorkspaceIdentityMapper,
} from "@zcode/services/node";
import {
  SERVER_REMOTE_PROTOCOL_VERSION,
  TOPIC_RESOURCE_RELAY_CHANNEL,
  serverRemoteInfoOutputSchema,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_RPC_HOST_CAPABILITY_HEADER,
  ZCODE_VERSION,
  type ServerRemoteInfo,
} from "@zcode/shared";
import { createHostCapabilityStore, type HostCapabilityStore } from "./hostCapability.js";
import { CoreUpdateGate } from "./updateIdle.js";

export interface CoreHttpServer {
  host: string;
  port: number;
  close: () => Promise<void>;
}

interface CoreHttpServerOptions {
  host?: string;
  port?: number;
  serverId?: string;
  ingressToken?: string;
  hostCapabilityStore?: HostCapabilityStore;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  topicResourcePeers?: TopicResourcePeers;
  updateGate?: CoreUpdateGate;
}

const WEBSOCKET_DRAIN_TIMEOUT_MS = 250;
const log = createServiceLogger("server-core");

// 服务停机和 socket error/close 共用一次注销；不能等 WebSocket 排空窗口结束才封新写。
const detachBySocket = new WeakMap<WebSocket, () => void>();

async function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) {
    detachBySocket.get(client)?.();
    // HTTP server.close() 不会收敛已经 upgrade 的 WebSocket，活跃 desktop
    // continuous 连接会让 Core 的 shutdown ack 永远发不出去。先发 close frame 给正常
    // 客户端一个短暂排空窗口，再 terminate 兜底，保证 Supervisor 能在预算内释放资源。
    client.close(1001, "Server shutting down");
  }
  const deadline = Date.now() + WEBSOCKET_DRAIN_TIMEOUT_MS;
  while (wss.clients.size > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve, reject) => {
    wss.close((error?: Error) => (error ? reject(error) : resolve()));
  });
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function wrapWebSocket(ws: WebSocket): ISocket {
  const data = new Emitter<VSBuffer>();
  const close = new Emitter<void>();
  ws.on("message", (raw) =>
    data.fire(VSBuffer.wrap(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer))),
  );
  ws.on("close", () => close.fire());
  ws.on("error", () => close.fire());
  return {
    onData: data.event,
    onClose: close.event,
    onEnd: close.event,
    write(buffer) {
      if (ws.readyState === ws.OPEN) ws.send(buffer.buffer);
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

// Source 内部 route 已 canonicalize；反向请求必须还原 Desktop 的 stable identity，
// 否则同一 attachment 会被 registry 判成跨工作区请求。
function mapResourceChannel(
  channel: IChannel | undefined,
  mapper: SourceServerWorkspaceIdentityMapper | undefined,
): IChannel | undefined {
  if (!channel || !mapper) return channel;
  return {
    async call<T>(command: string, args?: unknown, token?: CancellationToken) {
      const result = await channel.call<T>(command, mapper.mapOutgoing(args), token);
      return mapper.mapIncoming(result);
    },
    listen<T>(event: string, args?: unknown) {
      return Event.map(channel.listen<T>(event, mapper.mapOutgoing(args)), (value) =>
        mapper.mapIncoming(value),
      );
    },
  };
}

function restrictTerminalChannels(services: ServiceCollection, overrides: Map<string, unknown>): void {
  // Provisioning envelope 携带跨 Environment 的 Personal 配置与凭据，只允许受信 Desktop Host
  // 通过 /ws/host 下发；/ws 上的 Web / 手机 replayable 客户端即使知道频道名，也只能拿到抛错 stub，
  // 不能把凭据写进本 Source Server。
  if (services.getOptional(IProviderProvisioningTargetService)) {
    overrides.set(IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
      },
    });
  }
  // 受管 worktree 的创建与设备级管理只给受信 Desktop Host（docs/git/worktree.md §6.1）：/ws 上的
  // Web / 手机 replayable 客户端没有对应界面，知道频道名也只能拿到抛错 stub，不能创建或删除 worktree。
  const rejectWorktree = async () => {
    throw new Error("worktree.desktop-only");
  };
  // ProxyChannel 按 RPC 约定把 on + 大写字母开头的属性当作事件订阅：事件给空事件，方法一律拒绝。
  const noEvent = () => ({ dispose() {} });
  const stub = new Proxy(
    {},
    {
      get: (_target, key) =>
        typeof key !== "string" ? undefined : /^on[A-Z]/.test(key) ? noEvent : rejectWorktree,
    },
  );
  if (services.getOptional(IManagedWorktreeService))
    overrides.set(IManagedWorktreeService.channelName, stub);
  if (services.getOptional(IManagedWorktreeInventoryService))
    overrides.set(IManagedWorktreeInventoryService.channelName, stub);
}

function exposeWebSocket(
  ws: WebSocket,
  services: ServiceCollection,
  updateGate: CoreUpdateGate,
  clientMode: ZCodeAgentV4ClientMode,
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
): void {
  const socket = wrapWebSocket(ws);
  const protocol = new SocketProtocol(socket);
  const rawServer = new ChannelServer(protocol, "server");
  const loggedServer = new LoggingChannelServer(rawServer, (...args) =>
    log.debug(undefined, ...args),
  );
  const server = workspaceIdentityMapper
    ? new SourceServerWorkspaceIdentityChannelServer(loggedServer, workspaceIdentityMapper)
    : loggedServer;
  const agentService = services.getOptional(IZCodeAgentService);
  const reverseClient =
    clientMode === "desktop-continuous" && resourcePeers ? new ChannelClient(protocol) : undefined;
  const rawResourceChannel = reverseClient?.getChannel(TOPIC_RESOURCE_RELAY_CHANNEL);
  const resourceChannel = mapResourceChannel(rawResourceChannel, workspaceIdentityMapper);
  const peer = resourceChannel ? resourcePeers?.attach(resourceChannel) : undefined;
  const connectionContext = {
    connectionId: `server-core-ws-${randomUUID()}`,
    clientMode,
    role:
      clientMode === "desktop-continuous"
        ? ("trusted-host-relay" as const)
        : ("terminal-client" as const),
  };
  const scope = agentService
    ? createZCodeAgentConnectionScope(
        peer ? peer.wrapAgent(agentService) : agentService,
        connectionContext,
        // relay 包装器不是执行权威，Web 与 Desktop 必须共享底层 Agent 的写归属。
        agentService,
      )
    : undefined;
  const overrides = new Map<string, unknown>();
  if (scope) {
    overrides.set(IZCodeAgentService.channelName, scope.service);
  }
  if (clientMode !== "desktop-continuous") restrictTerminalChannels(services, overrides);

  const detach = () => {
    if (detachBySocket.get(ws) !== detach) return;
    detachBySocket.delete(ws);
    // scope.dispose 在首个 await 前撤销写权。其余注销也要交给同一排空屏障，
    // 否则其中一项同步抛错会跳过后面的连接，甚至让已失败的清理收到成功 ACK。
    updateGate.detach(async () => {
      const releases = [
        () => scope?.dispose(),
        () => peer?.dispose(),
        () => reverseClient?.dispose(),
        () => rawServer.dispose(),
      ];
      const results = await Promise.allSettled(releases.map(async (release) => release()));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
  };
  detachBySocket.set(ws, detach);
  socket.onClose(detach);
  try {
    // 更新门仍包住所有业务调用；Task、Session 等转调复用本连接的写权。
    const guarded = updateGate.guard(server);
    if (scope && !scope.bindSourceChannels) throw new Error("fault.connection.closed");
    services.exposeOnChannelServer(scope?.bindSourceChannels?.(guarded) ?? guarded, overrides);
  } catch (error) {
    detach();
    ws.close(1011, "RPC setup failed");
    throw error;
  }
}

export async function createCoreHttpServer(
  services: ServiceCollection,
  options: CoreHttpServerOptions = {},
): Promise<CoreHttpServer> {
  const app = new Hono();
  // 嵌入入口也等待连接注销，但没有实际 Agent 探测器时绝不提供空闲证明。
  const updateGate = options.updateGate ?? new CoreUpdateGate(async () => false, () => true);
  let closing: Promise<void> | undefined;
  const isClosing = () => !!closing || services.lifecycle !== "open";
  const open = (ws: WebSocket, mode: ZCodeAgentV4ClientMode) => {
    // 请求通过中间件之后、升级完成之前也可能发起停止。
    if (isClosing()) {
      ws.close(1001, "Server shutting down");
      return;
    }
    try {
      exposeWebSocket(ws, services, updateGate, mode, options.workspaceIdentityMapper,
        mode === "desktop-continuous" ? options.topicResourcePeers : undefined);
    } catch (error) {
      // 修复原因（2026-12-27）：RPC 连接装配没有请求 traceId，错误文案应放在正文而非 trace 前缀。
      log.error(undefined, "failed to attach Source Server RPC connection", error);
      ws.close(1011, "RPC setup failed");
    }
  };
  const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app });
  const host = options.host ?? "127.0.0.1";
  if (!isLoopbackHost(host)) {
    // Core 只允许本机或隧道入口；配置 ingress token 也不允许直接对外监听。
    throw new Error(
      `Non-loopback host ${host} requires authentication before the server can listen`,
    );
  }
  const ingressToken = options.ingressToken?.trim();
  const info: ServerRemoteInfo = serverRemoteInfoOutputSchema.parse({
    serverId: options.serverId ?? hostname() ?? "zcode-server",
    version: ZCODE_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    authRequired: Boolean(ingressToken),
    workspaces: [],
    compatibility: ZCODE_COMPATIBILITY_MANIFEST,
    identity: { osUser: resolveServerOsUser(), hostname: hostname() },
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
      virtualProjects: true,
      managedWorktrees: true,
    },
  });
  // 裸 Set 无法落实 expiresAt，未消费的 capability 会一直有效并持续累积。
  // 使用与 packages/server 兼容的 TTL 一次性 store，使有效期和消费语义与返回信息一致。
  const capabilities = options.hostCapabilityStore ?? createHostCapabilityStore();
  app.use("*", async (context, next) => {
    if (isClosing()) {
      return context.json({ error: "Server shutting down" }, 503);
    }
    if (!ingressToken) {
      await next();
      return;
    }
    const authorization = context.req.header("authorization");
    const bearerToken = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length).trim()
      : undefined;
    const queryToken = new URL(context.req.url).searchParams.get("token")?.trim();
    const candidate = bearerToken || queryToken;
    const authenticated = candidate
      ? (() => {
          const expected = Buffer.from(ingressToken);
          const received = Buffer.from(candidate);
          return expected.length === received.length && timingSafeEqual(expected, received);
        })()
      : false;
    if (authenticated) {
      await next();
      return;
    }
    if (context.req.path === "/api/server-info") {
      return context.json({
        version: info.version,
        protocolVersion: info.protocolVersion,
        authRequired: true,
        compatibility: info.compatibility,
      });
    }
    return context.json({ error: "Ingress authentication required" }, 401);
  });
  app.get("/api/server-info", (context) => context.json(info));
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_event, socket) {
        open(socket.raw as WebSocket, "web-remote-replayable");
      },
    })),
  );
  app.use("/ws/host", async (context, next) => {
    const capability = context.req.header(ZCODE_RPC_HOST_CAPABILITY_HEADER);
    if (!capabilities.consume(capability)) {
      return context.json({ error: "Invalid or expired host capability" }, 401);
    }
    await next();
  });
  app.get(
    "/ws/host",
    upgradeWebSocket(() => ({
      onOpen(_event, socket) {
        open(socket.raw as WebSocket, "desktop-continuous");
      },
    })),
  );
  app.post("/api/rpc-host-capability", (context) => context.json(capabilities.issue()));
  const server = serve({ fetch: app.fetch, hostname: host, port: options.port ?? 0 });
  // listen 失败只有 error、没有 listening。不能让 Core 永远卡在 starting 或上报回退端口 0。
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    injectWebSocket(server);
    const address = server.address();
    if (!address || typeof address === "string" || !address.port) {
      throw new Error("Source Server listener has no TCP address");
    }
    const close = async (): Promise<void> => {
      updateGate.beginClosing();
      // 先停止接收新连接，再等待已升级连接和此前已断线的异步注销。任一路失败仍排空其它路径。
      const httpClosed = new Promise<void>((resolve, reject) => {
        server.close((error?: Error) => (error ? reject(error) : resolve()));
      });
      // WS close 期间仍可能收到最后一次断连。不能让并发启动的 drain 在这次注销登记前就返回。
      const outcomes = await Promise.allSettled([httpClosed, closeWebSocketServer(wss)]);
      await updateGate.drain();
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    };
    return {
      host,
      port: address.port,
      close: () => {
        updateGate.beginClosing();
        // 注销可能同步重入；先发布唯一关闭 Promise，再进入 socket 回调。
        return (closing ??= Promise.resolve().then(close));
      },
    };
  } catch (error) {
    server.close();
    throw error;
  }
}
