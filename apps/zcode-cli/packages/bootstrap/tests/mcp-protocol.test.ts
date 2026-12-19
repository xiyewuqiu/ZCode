import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpPort } from "@zcode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  zcodeMcpListResultSchema,
  zcodeMcpListParamsSchema,
  zcodeProtocolMethods,
  zcodeProtocolSessionMethodContracts,
} from "@zcode/shared";
import { listMcpServers } from "../src/zcode-protocol/mcp.js";
import { createMcpAdapter } from "@zcode/adapters/mcp";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

describe("mcp protocol contracts", () => {
  it("registers mcp/list", () => {
    expect(zcodeProtocolMethods.mcpList).toBe("mcp/list");
    expect(zcodeProtocolSessionMethodContracts[zcodeProtocolMethods.mcpList]).toBeDefined();
  });

  it("parses an MCP status snapshot", () => {
    const parsed = zcodeMcpListResultSchema.parse({
      statuses: {
        filesystem: {
          status: "disconnected",
          transport: "stdio",
          toolCount: 0,
          updatedAt: "2026-06-23T00:00:00.000Z",
        },
      },
    });

    expect(parsed.statuses.filesystem?.status).toBe("disconnected");
  });

  it("defaults mcp/list mode to connect and accepts status-only mode", () => {
    expect(
      zcodeMcpListParamsSchema.parse({
        workspace: {
          workspaceKey: "/tmp/project",
          workspacePath: "/tmp/project",
        },
      }).mode,
    ).toBe("connect");

    expect(
      zcodeMcpListParamsSchema.parse({
        workspace: {
          workspaceKey: "/tmp/project",
          workspacePath: "/tmp/project",
        },
        mode: "status",
      }).mode,
    ).toBe("status");
  });

  it("rejects invalid MCP status values", () => {
    expect(() =>
      zcodeMcpListResultSchema.parse({
        statuses: {
          broken: {
            status: "unknown",
            transport: "stdio",
            toolCount: 0,
            updatedAt: "2026-06-23T00:00:00.000Z",
          },
        },
      }),
    ).toThrow();
  });

  it("parses HTTP MCP OAuth client credentials in protocol params", () => {
    const parsed = zcodeMcpListParamsSchema.parse({
      workspace: {
        workspaceKey: "/tmp/project",
        workspacePath: "/tmp/project",
      },
      mcpServers: [
        {
          name: "protected",
          type: "http",
          url: "https://mcp.example.test/mcp",
          headers: [],
          oauth: {
            type: "client_credentials",
            clientId: "zcode-client",
            clientSecret: "secret",
            scope: "mcp:tools",
          },
        },
      ],
    });

    expect(parsed.mcpServers?.[0]).toMatchObject({
      name: "protected",
      oauth: {
        type: "client_credentials",
        clientId: "zcode-client",
      },
    });
  });

  it("parses HTTP MCP OAuth authorization code in protocol params", () => {
    const parsed = zcodeMcpListParamsSchema.parse({
      workspace: {
        workspaceKey: "/tmp/project",
        workspacePath: "/tmp/project",
      },
      mcpServers: [
        {
          name: "figma",
          type: "http",
          url: "https://mcp.figma.com/mcp",
          headers: [],
          oauth: {
            type: "authorization_code",
            clientName: "ZCode",
            redirectPath: "/oauth/callback/mcp/figma",
            scope: "mcp:connect",
          },
        },
      ],
    });

    expect(parsed.mcpServers?.[0]).toMatchObject({
      name: "figma",
      oauth: {
        type: "authorization_code",
        clientName: "ZCode",
        redirectPath: "/oauth/callback/mcp/figma",
        scope: "mcp:connect",
      },
    });
  });
});

// Bugfix 回归：设置页刷新的 mcp/list 必须带 revalidate，否则进程级 `protocol-settings` lease
// 会命中连接池里的旧 entry 并回放陈旧快照（由 adapter 统一校验与恢复）。
describe("mcp/list connection revalidation", () => {
  it.each([undefined, "404"])(
    "projects internal diagnostics out of strict status responses: %s",
    async (errorCode) => {
      const root = await mkdtemp(join(tmpdir(), "zcode-mcp-status-projection-"));
      const adapter = createMcpAdapter();
      await adapter.connectServer("disabled", { type: "stdio", command: "node", enabled: false });
      const statuses = await adapter.status();
      // 使用真实 adapter 的状态形状，包括值为 undefined 但实际存在的内部键。
      statuses.disabled!.errorCode = errorCode;
      const context = {
        deps: {
          env: { ...process.env, ZCODE_STORAGE_DIR: join(root, "cli") },
          mcpPort: {
            status: async () => statuses,
            listTools: () => adapter.listTools(),
            connectConfiguredServers: async () => ({ statuses, tools: [] }),
            // 设置页读取会经过工作区信任 guard：被拦截的声明在连接准入处断开。
            disconnectServer: async () => undefined,
          },
        },
      } as unknown as ZCodeProtocolAgentServerContext;
      try {
        for (const mode of ["connect", "status"] as const) {
          const result = await listMcpServers(context, {
            workspace: { workspaceKey: root, workspacePath: root },
            mcpServers: [],
            mode,
          });
          expect(result.statuses.disabled).toMatchObject({
            status: "disabled",
            transport: "stdio",
            toolCount: 0,
          });
          expect(result.statuses.disabled).not.toHaveProperty("errorCode");
        }
        const connecting = Promise.withResolvers<{ statuses: typeof statuses; tools: [] }>();
        context.deps.mcpPort!.connectConfiguredServers = () => connecting.promise;
        statuses.disabled!.status = "connecting";
        statuses.disabled!.authorization = {
          type: "oauth_authorization_code",
          authorizationUrl: "https://auth.example.test/authorize",
          startedAt: new Date().toISOString(),
        };
        try {
          const pending = await listMcpServers(context, {
            workspace: { workspaceKey: root, workspacePath: root },
            mcpServers: [],
            mode: "connect",
          });
          expect(pending.statuses.disabled).toMatchObject({
            status: "connecting",
            authorization: statuses.disabled!.authorization,
          });
          expect(pending.statuses.disabled).not.toHaveProperty("errorCode");
        } finally {
          connecting.resolve({ statuses, tools: [] });
        }
      } finally {
        await adapter.close();
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it("asks the pool to revalidate on the default connect mode and skips it for status mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-mcp-list-revalidate-"));
    const previousStorageDir = process.env.ZCODE_STORAGE_DIR;
    process.env.ZCODE_STORAGE_DIR = join(root, "cli");
    const connectConfiguredServers = vi.fn(async () => ({ statuses: {}, tools: [] }));
    const status = vi.fn(async () => ({}));
    const mcpPort = {
      callTool: vi.fn(),
      close: vi.fn(async () => undefined),
      connectConfiguredServers,
      connectServer: vi.fn(),
      disconnectServer: vi.fn(),
      listTools: vi.fn(async () => []),
      status,
    } as unknown as McpPort;
    const context = {
      deps: { env: process.env, mcpPort },
    } as unknown as ZCodeProtocolAgentServerContext;
    const params = {
      mcpServers: [],
      workspace: { workspaceKey: root, workspacePath: root },
    };

    try {
      await listMcpServers(context, params);
      expect(connectConfiguredServers).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ revalidate: true }),
      );

      connectConfiguredServers.mockClear();
      await listMcpServers(context, { ...params, mode: "status" });
      expect(connectConfiguredServers).not.toHaveBeenCalled();
    } finally {
      if (previousStorageDir === undefined) delete process.env.ZCODE_STORAGE_DIR;
      else process.env.ZCODE_STORAGE_DIR = previousStorageDir;
      await rm(root, { force: true, recursive: true });
    }
  });
});

import { convertToZCodeAgentMcpServer, zcodeProtocolMcpServerSchema } from "@zcode/shared";
import { protocolMcpServersToRuntimeMcpConfig } from "../src/zcode-protocol/protocol-mcp-config.js";

it("preserves workspace provenance and cwd from Host DTO to runtime; rejects arbitrary runtime source", () => {
  const dto = convertToZCodeAgentMcpServer(
    "probe",
    { type: "stdio", command: "node", cwd: "tools", args: ["server.mjs"], env: { TEST: "1" } },
    "workspace",
  );
  const parsed = zcodeProtocolMcpServerSchema.parse(dto);
  expect(protocolMcpServersToRuntimeMcpConfig([parsed])?.servers.probe).toMatchObject({
    source: { kind: "workspace" },
    cwd: "tools",
    env: { TEST: "1" },
  });
  expect(zcodeProtocolMcpServerSchema.safeParse({ ...dto, source: { kind: "user" } }).success).toBe(
    false,
  );
});

/**
 * 设置页租约必须归还引用。
 *
 * 背景（实测）：`protocol-settings` 是进程级 lease，从 acquire 到进程退出都不释放。
 * 连接池的空闲回收判定是 `entry.refs.size === 0`，所以只要这个 lease 持有过某个
 * server，30 秒回收定时器永远不会被 arm。表现为重启后即使什么都不做，5 个官方插件
 * MCP 宿主进程（documents/presentations/spreadsheets/pdf/zcode-site，约 150MB）
 * 也长期驻留。
 *
 * 修法是设置页用完连接后归还引用（disconnectServer），让池子自己回收。
 * 这组用例钉住「会归还」和「只读轮询不归还」两个方向。
 */
describe("设置页 MCP 租约归还", () => {
  /**
   * 为什么用真实计时器 + 极短窗口，而不用 vi.useFakeTimers：
   *
   * `listMcpServers` 内部的 `waitForOAuthAuthorizationSnapshot` 用真实 `delay()`
   * 轮询（最长 5s、每 100ms 一次），判断依据是 `Date.now()`。fake timers 会同时
   * 冻结 `Date.now()` 与定时器，那段轮询永远不返回——测试会挂死而不是失败。
   * 所以这里通过 `ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS` 把空闲窗口压到
   * 几十毫秒，用真实时间等它自然触发。
   *
   * 忠实模拟连接池的 lease 语义：`status()` 只报**本 lease 实际连上**的 server，
   * `connectConfiguredServers` 才把它们登记进来，`disconnectServer` 移除登记。
   * 最初的 mock 让 `status()` 无条件返回 connected，于是 `settingsPort()` 首次
   * 调用时的既有清理分支就把它们断了——那是 mock 的错，不是实现的错。
   */
  function createFakePort(options: { connectGate?: Promise<void>; oauthGate?: Promise<void> }) {
    const connectedNames = new Set<string>();
    const disconnected: string[] = [];
    const connectCalls: string[][] = [];

    const statusMap = () =>
      Object.fromEntries(
        [...connectedNames].map((name) => [
          name,
          {
            status: "connected" as const,
            transport: "stdio" as const,
            toolCount: 1,
            updatedAt: "t",
          },
        ]),
      );

    return {
      disconnected,
      connectCalls,
      get connected() {
        return [...connectedNames];
      },
      port: {
        status: async () => statusMap(),
        listTools: async () => [],
        connectConfiguredServers: async (servers: Record<string, { enabled?: boolean }>) => {
          const names = Object.entries(servers)
            .filter(([, config]) => config.enabled !== false)
            .map(([name]) => name);
          connectCalls.push(names);
          // 与真实 pool 一致：先登记 lease 引用，再 await 握手。
          for (const name of names) connectedNames.add(name);
          if (options.oauthGate) await options.oauthGate;
          if (options.connectGate) await options.connectGate;
          return { statuses: statusMap(), tools: [] };
        },
        disconnectServer: async (name: string) => {
          disconnected.push(name);
          connectedNames.delete(name);
          return {
            status: "disconnected" as const,
            transport: "stdio" as const,
            toolCount: 0,
            updatedAt: "t",
          };
        },
      },
    };
  }

  function createContext(fake: ReturnType<typeof createFakePort>, root: string) {
    return {
      logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
      deps: {
        env: { ...process.env, ZCODE_STORAGE_DIR: join(root, "cli") },
        mcpPort: fake.port,
      },
    } as unknown as ZCodeProtocolAgentServerContext;
  }

  const serversFor = (names: readonly string[]) =>
    names.map((name) => ({
      name,
      command: "node",
      args: [] as string[],
      env: [] as Array<{ name: string; value: string }>,
      isolation: "workspace" as const,
    }));

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const originalWindow = process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS;
  afterEach(() => {
    if (originalWindow === undefined) delete process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS;
    else process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS = originalWindow;
  });

  it("connect 模式在空闲窗口后归还全部连接", async () => {
    process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS = "40";
    const root = await mkdtemp(join(tmpdir(), "zcode-mcp-release-"));
    try {
      const fake = createFakePort({});
      const result = await listMcpServers(createContext(fake, root), {
        workspace: { workspaceKey: root, workspacePath: root },
        mcpServers: serversFor(["documents", "pdf"]),
        mode: "connect",
      } as never);
      expect(Object.keys(result.statuses)).toEqual(
        expect.arrayContaining(["documents", "pdf"]),
      );
      // 请求刚返回时不能立刻断开：设置页可能马上再刷新。
      // 只看本用例配置的 server —— settingsPort 首次调用还会清理真实插件 server。
      const mine = () => fake.disconnected.filter((name) => name === "documents" || name === "pdf");
      expect(mine()).toEqual([]);
      expect(fake.connected.filter((n) => n === "documents" || n === "pdf").sort()).toEqual([
        "documents",
        "pdf",
      ]);

      await sleep(150);
      expect(mine().sort()).toEqual(["documents", "pdf"]);
      expect(fake.connected.filter((n) => n === "documents" || n === "pdf")).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("status 模式只读，绝不建立连接也不调度释放", async () => {
    process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS = "40";
    const root = await mkdtemp(join(tmpdir(), "zcode-mcp-release-"));
    try {
      const fake = createFakePort({});
      await listMcpServers(createContext(fake, root), {
        workspace: { workspaceKey: root, workspacePath: root },
        mcpServers: serversFor(["documents"]),
        mode: "status",
      } as never);
      await sleep(150);
      expect(fake.disconnected).toEqual([]);
      // status 模式不发起任何连接。
      expect(fake.connectCalls).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("连接进行中到点的定时器不得断开该连接（真实竞态）", async () => {
    // 竞态：pool 是「先把 server 记进 lease，再 await 握手」，所以慢握手期间
    // `status()` 已经能看到这些 server。没有 claim 时，上一个请求到点的释放会
    // 把它们断掉（OAuth 场景更糟：closeEntry 会 abort 授权信号）。
    //
    // 测法要点：第二个请求必须**卡在 connectConfiguredServers 里面**，
    // 而不是卡在后续的 OAuth 状态轮询上——后者有 5s 上限，会把断言窗口
    // 拖到无法预期。所以 gate 放在 connectConfiguredServers 的第一行，
    // 握手主体根本不执行。
    process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS = "120";
    const root = await mkdtemp(join(tmpdir(), "zcode-mcp-release-"));
    try {
      const gate = Promise.withResolvers<void>();
      const realPort = createFakePort({});
      let gateArmed = false;
      const gatedPort = {
        ...realPort.port,
        connectConfiguredServers: async (servers: Record<string, unknown>) => {
          // 只有第二次握手会卡住。
          if (gateArmed) await gate.promise;
          return realPort.port.connectConfiguredServers(servers as never);
        },
      };
      const context = {
        logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
        deps: {
          env: { ...process.env, ZCODE_STORAGE_DIR: join(root, "cli") },
          mcpPort: gatedPort,
        },
      } as unknown as ZCodeProtocolAgentServerContext;
      const params = {
        workspace: { workspaceKey: root, workspacePath: root },
        mcpServers: serversFor(["documents"]),
        mode: "connect" as const,
      };
      const mine = () => realPort.disconnected.filter((name) => name === "documents");

      // 第一次：正常完成并在 120ms 后释放（这里等它释放完，清空基线）。
      await listMcpServers(context, params as never);
      await sleep(200);
      const baseline = mine().length;
      expect(baseline, "首个请求应当已经完成一次释放").toBe(1);

      // 第二次：握手卡住。claim 必须在握手之前取消挂起定时器。
      gateArmed = true;
      const second = listMcpServers(context, params as never);
      await sleep(30);

      // 跨越一个完整窗口：释放必须因为 claim 而放弃，不能断正在连接的 documents。
      await sleep(250);
      expect(mine().length, "握手期间不得有任何断开").toBe(baseline);

      gate.resolve();
      await second;
      // 第二个请求结束后重新调度，这才允许释放。
      await sleep(250);
      expect(mine().length, "第二个请求结束后应释放一次").toBe(baseline + 1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("OAuth 授权挂起期间不断开，连接结束后才调度", async () => {
    process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS = "40";
    const root = await mkdtemp(join(tmpdir(), "zcode-mcp-release-"));
    try {
      const oauth = Promise.withResolvers<void>();
      const fake = createFakePort({ oauthGate: oauth.promise });

      const pending = listMcpServers(createContext(fake, root), {
        workspace: { workspaceKey: root, workspacePath: root },
        mcpServers: serversFor(["documents"]),
        mode: "connect",
      } as never);
      await sleep(120);

      // 授权窗内推进大量时间，绝不能断开。
      const mine = () => fake.disconnected.filter((name) => name === "documents");
      expect(mine()).toEqual([]);

      oauth.resolve();
      await pending;
      await sleep(150);
      expect(mine()).toEqual(["documents"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("连接抛错时仍会调度释放（否则部分登记会永久钉住）", async () => {
    process.env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS = "40";
    const root = await mkdtemp(join(tmpdir(), "zcode-mcp-release-"));
    try {
      const fake = createFakePort({});
      const failingPort = {
        ...fake.port,
        connectConfiguredServers: async () => {
          // 模拟 Promise.all 里前几个已登记引用、随后整批 reject。
          await fake.port.connectConfiguredServers({ documents: { enabled: true } } as never);
          throw new Error("connect failed");
        },
      };
      const context = {
        logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
        deps: {
          env: { ...process.env, ZCODE_STORAGE_DIR: join(root, "cli") },
          mcpPort: failingPort,
        },
      } as unknown as ZCodeProtocolAgentServerContext;

      await expect(
        listMcpServers(context, {
          workspace: { workspaceKey: root, workspacePath: root },
          mcpServers: serversFor(["documents"]),
          mode: "connect",
        } as never),
      ).rejects.toThrow();

      // 即使连接失败，也必须安排回收：documents 已经被登记过。
      await sleep(150);
      expect(fake.disconnected.filter((name) => name === "documents")).toEqual(["documents"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
