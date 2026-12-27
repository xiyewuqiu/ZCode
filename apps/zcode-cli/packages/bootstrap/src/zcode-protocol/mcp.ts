import { createWorkspaceMcpTrust } from "../workspace-mcp-trust/index.js";
import {
  zcodeWorkspaceMcpTrustParamsSchema,
  type ZCodeWorkspaceMcpTrustResult,
} from "@zcode/shared";
import { createConfig, resolvePath } from "@zcode/adapters/config";
import type { Logger, McpConnectionSnapshot, McpPort, McpServerStatus } from "@zcode/contracts";
import {
  zcodeMcpListParamsSchema,
  zcodeMcpListResultSchema,
  type ZCodeMcpListResult,
} from "@zcode/shared";
import {
  listMcpServerStatuses,
  omitMcpServers,
  resolveTrustedOfficialCuaServerNames,
} from "../mcp-config.js";
import { StartupTimer, startupNow } from "../startup-logging.js";
import { getCliStorageRoot } from "../app/paths.js";
import { resolveStartupPlugins } from "../app/startup-marks.js";
import { protocolMcpServersToRuntimeMcpConfig } from "./protocol-mcp-config.js";
import { parseParams, type ZCodeProtocolAgentServerContext } from "./server-types.js";

const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLogger,
};

const MCP_OAUTH_AUTHORIZATION_STATUS_WAIT_MS = 5_000;
const MCP_OAUTH_AUTHORIZATION_STATUS_POLL_MS = 100;

/** 设置页查询。status 只读同工作区的现有状态；默认或 connect 重新核验配置和连接。 */
export async function listMcpServers(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodeMcpListResult> {
  const params = parseParams(zcodeMcpListParamsSchema, rawParams);
  const workingDirectory = params.workspace.workspacePath;
  const configResult = createConfig({
    env: context.deps.env,
    workingDirectory,
  });
  const cliStorageRoot = getCliStorageRoot(resolvePath(configResult.config.storage.dir));
  const startupTimer = new StartupTimer(
    context.logger ?? noopLogger,
    {
      module: "bootstrap.zcode_protocol.mcp",
      workspaceKey: params.workspace.workspaceKey,
      workspacePath: params.workspace.workspacePath,
    },
    startupNow(),
  );
  const pluginOutcome = await resolveStartupPlugins({
    cliStorageRoot,
    configResult,
    env: context.deps.env,
    logger: context.logger,
    options: {
      pluginPreparation: context.deps?.pluginPreparation,
      pluginDiscovery: context.deps?.pluginDiscovery,
      runtimeConfig: {
        memory: { workspaceIdentity: params.workspace.workspaceIdentity },
        remoteSessionId: params.workspace.remoteSessionId,
      },
    },
    startupTimer,
    workingDirectory,
  });
  const explicitMcpServersProvided = params.mcpServers !== undefined;
  const explicitRuntimeMcp = protocolMcpServersToRuntimeMcpConfig(params.mcpServers);
  const configuredMcpServers = {
    ...pluginOutcome.mcpServers,
    // 修复原因：忽略 Host 显式传入的服务器列表会漏掉回退配置，导致设置页误报断连。
    // 即使传入空数组也不改用 CLI 配置；插件提供的服务器另行合并。
    ...(explicitMcpServersProvided
      ? (explicitRuntimeMcp?.servers ?? {})
      : configResult.config.mcp.servers),
  };
  const trustedOfficialCuaServerNames = resolveTrustedOfficialCuaServerNames(
    configuredMcpServers,
    pluginOutcome.mcpServers,
  );
  const authority = createWorkspaceMcpTrust({
    workingDirectory,
    workspaceIdentity: params.workspace.workspaceIdentity,
    env: context.deps.env,
  });
  const reviews = await authority.inspect();
  const untrustedProjectMcpServers = new Set(
    Object.entries(reviews)
      .filter(([, review]) => !review.trusted)
      .map(([name]) => name),
  );
  for (const [name, config] of Object.entries(configuredMcpServers)) {
    if (!config.source && configResult.sources.mcp.serverSources[name] === "project") {
      configuredMcpServers[name] = { ...config, source: { kind: "workspace" } };
    } else if (!config.source && configResult.sources.mcp.serverSources[name] === "user") {
      configuredMcpServers[name] = { ...config, source: { kind: "user" } };
    }
  }
  const withReviews = async (statuses: Record<string, McpServerStatus>) => {
    for (const [name, review] of Object.entries(await authority.inspect())) {
      const config = configuredMcpServers[name];
      if (
        config?.source?.kind === "user" ||
        config?.source?.kind === "plugin" ||
        config?.source?.kind === "builtin"
      )
        continue;
      statuses[name] = {
        ...(statuses[name] ?? {
          status: "disconnected",
          transport: review.transport,
          toolCount: 0,
          updatedAt: new Date().toISOString(),
        }),
        ...(!review.configuredEnabled
          ? { status: "disabled" as const, toolCount: 0 }
          : !review.trusted
            ? { status: "untrusted" as const, toolCount: 0 }
            : {}),
        workspaceTrust: review,
      };
    }
    return statuses;
  };
  if (params.mode === "status") {
    // 修复原因：只读轮询若接管共享租约，会取消其他工作区的授权。只读取同工作区现有租约。
    const cached = context.deps.mcpPort && settingsPorts.get(context.deps.mcpPort);
    const current = cached?.workspaceKey === params.workspace.workspaceKey ? cached : undefined;
    await current?.ready;
    let statuses = await listMcpServerStatuses(
      current && !current.controller.signal.aborted ? current.port : undefined,
      configuredMcpServers,
      untrustedProjectMcpServers,
    );
    // 读取期间被显式切换时，丢弃共享 lease 的迟到快照，避免串入新 owner 的状态。
    if (current?.controller.signal.aborted) {
      statuses = await listMcpServerStatuses(
        undefined,
        configuredMcpServers,
        untrustedProjectMcpServers,
      );
    }
    return projectMcpListResult(await withReviews(statuses));
  }

  const mcpPort = context.deps.mcpPort
    ? await settingsPort(context.deps.mcpPort, params.workspace.workspaceKey, authority)
    : undefined;
  // 连接前使旧释放计时失效；握手期间暂存的服务器引用已经能被 status 读到。
  if (mcpPort && context.deps.mcpPort) claimSettingsLease(context.deps.mcpPort);
  try {
    if (mcpPort) {
      // 显式刷新需要收敛配置增删并复核已有连接，不能直接复用上次的健康快照。
      const connectPromise = mcpPort.connectConfiguredServers(
        omitMcpServers(
          configuredMcpServers,
          untrustedProjectMcpServers,
          trustedOfficialCuaServerNames,
        ),
        {
          revalidate: true,
          workingDirectory,
          workspaceIdentity: params.workspace.workspaceIdentity,
        },
      );
      const pendingAuthorizationSnapshot = await waitForOAuthAuthorizationSnapshot(
        mcpPort,
        connectPromise,
      );
      if (pendingAuthorizationSnapshot) {
        void connectPromise
          .catch((error) => {
            context.logger?.warn("MCP background authorization connection failed", {
              error: error instanceof Error ? error.message : String(error),
              event: "mcp.authorization.background.failed",
              workspaceKey: params.workspace.workspaceKey,
              workspacePath: params.workspace.workspacePath,
            });
          })
          // 授权快照可提前返回；后台连接结束后重新安排空闲释放。
          .finally(() => {
            if (context.deps.mcpPort)
              scheduleSettingsLeaseRelease(context.deps.mcpPort, context.logger);
          });
        return projectMcpListResult(await withReviews(pendingAuthorizationSnapshot.statuses));
      }
      await connectPromise;
    }
    const statuses = await listMcpServerStatuses(
      mcpPort,
      configuredMcpServers,
      untrustedProjectMcpServers,
    );
    return projectMcpListResult(await withReviews(statuses));
  } finally {
    // 修复原因：整批连接失败时，部分服务器可能已取得引用。包括提前返回在内的所有路径
    // 都要安排空闲释放；租约本身保留供后续设置请求使用。
    if (mcpPort && context.deps.mcpPort)
      scheduleSettingsLeaseRelease(context.deps.mcpPort, context.logger);
  }
}

function projectMcpListResult(statuses: Record<string, McpServerStatus>): ZCodeMcpListResult {
  // runtime 的诊断码不属于 App 状态协议；即使值为 undefined，直接透传也会触发严格 schema 拒绝。
  // 三种返回路径共用投影，只移除这个内部字段，其余公开字段仍严格校验。
  return zcodeMcpListResultSchema.parse({
    statuses: Object.fromEntries(
      Object.entries(statuses).map(([name, { errorCode: _errorCode, ...status }]) => [
        name,
        status,
      ]),
    ),
  });
}

async function waitForOAuthAuthorizationSnapshot(
  mcpPort: McpPort,
  connectPromise: Promise<McpConnectionSnapshot>,
): Promise<McpConnectionSnapshot | undefined> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < MCP_OAUTH_AUTHORIZATION_STATUS_WAIT_MS) {
    const race = await Promise.race([
      connectPromise.then(
        (snapshot) => ({ kind: "completed" as const, snapshot }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      ),
      delay(MCP_OAUTH_AUTHORIZATION_STATUS_POLL_MS).then(() => ({ kind: "poll" as const })),
    ]);

    if (race.kind === "completed") {
      return undefined;
    }
    if (race.kind === "failed") {
      throw race.error;
    }

    const statuses = await mcpPort.status();
    if (hasPendingOAuthAuthorization(statuses)) {
      return {
        statuses,
        tools: await mcpPort.listTools(),
      };
    }
  }

  return undefined;
}

function hasPendingOAuthAuthorization(statuses: Record<string, McpServerStatus>): boolean {
  return Object.values(statuses).some((status) => Boolean(status.authorization?.authorizationUrl));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const settingsPorts = new WeakMap<
  McpPort,
  { workspaceKey: string; port: McpPort; controller: AbortController; ready: Promise<void> }
>();

// 设置页复用进程级租约。连续刷新保留短暂复用窗口，空闲后归还引用，否则池无法回收闲置连接。
const SETTINGS_LEASE_IDLE_RELEASE_MS = 60_000;

/** 只有有限正数才能覆盖默认空闲窗口，单位为毫秒。 */
function resolveSettingsLeaseIdleReleaseMs(
  env: Readonly<Record<string, string | undefined>>,
): number {
  const raw = env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS?.trim();
  if (!raw) return SETTINGS_LEASE_IDLE_RELEASE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : SETTINGS_LEASE_IDLE_RELEASE_MS;
}

// 每个原始租约持有独立计时器与代际。新请求可在旧计时器等待状态快照时使其失效。
const settingsReleaseState = new WeakMap<
  McpPort,
  { timer: ReturnType<typeof setTimeout>; generation: number }
>();

/** 逐个归还设置页的服务器引用，不关闭租约；其他会话仍持有的连接由池继续管理。 */
async function releaseSettingsLease(
  raw: McpPort,
  logger: ZCodeProtocolAgentServerContext["logger"] | undefined,
  generation: number,
): Promise<void> {
  let names: string[];
  try {
    names = Object.keys(await raw.status());
  } catch (error) {
    // 读状态失败（例如租约已随进程关闭）只影响回收效率，不能静默吞掉。
    logger?.warn("Settings MCP lease status read failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "mcp.settings_lease.status_failed",
    });
    return;
  }
  // 修复原因：读取状态期间若已重新借用，旧快照不能用于断开新连接。
  if (settingsReleaseState.get(raw)?.generation !== generation) return;

  // 单个服务器释放失败时仍需处理其余服务器。
  for (const name of names) {
    try {
      await raw.disconnectServer(name);
    } catch (error) {
      logger?.warn("Settings MCP lease disconnect failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "mcp.settings_lease.disconnect_failed",
        mcpServerName: name,
      });
    }
  }

  // 修复原因：只删除缓存会留下仍可写入共享租约的旧代理。先撤销代理，再移除登记。
  settingsPorts.get(raw)?.controller.abort();
  settingsPorts.delete(raw);
}

/** 安排（或重置）设置页租约的空闲释放。 */
function scheduleSettingsLeaseRelease(
  raw: McpPort,
  logger: ZCodeProtocolAgentServerContext["logger"] | undefined,
): void {
  const pending = settingsReleaseState.get(raw);
  if (pending) clearTimeout(pending.timer);
  const generation = (pending?.generation ?? 0) + 1;
  const timer = setTimeout(
    () => {
      void releaseSettingsLease(raw, logger, generation);
    },
    resolveSettingsLeaseIdleReleaseMs(process.env),
  );
  // unref：进程退出不能被这个定时器拖住。
  timer.unref?.();
  settingsReleaseState.set(raw, { timer, generation });
}

/** 连接前取消旧定时器并递增代际，使仍在读取状态的旧释放请求失效。 */
function claimSettingsLease(raw: McpPort): void {
  const pending = settingsReleaseState.get(raw);
  if (!pending) return;
  clearTimeout(pending.timer);
  settingsReleaseState.set(raw, {
    timer: pending.timer,
    generation: pending.generation + 1,
  });
}

async function settingsPort(
  raw: McpPort,
  workspaceKey: string,
  authority: ReturnType<typeof createWorkspaceMcpTrust>,
): Promise<McpPort> {
  const previous = settingsPorts.get(raw);
  if (previous?.workspaceKey === workspaceKey) {
    await previous.ready;
    return previous.port;
  }
  // 旧 OAuth 可在切换后才完成；先使旧 gate 失效，禁止它继续向共享 lease 写入连接。
  previous?.controller.abort();
  const controller = new AbortController();
  const port = authority.guard(raw, controller.signal);
  // 清理只串行等待前次清理，不等待 OAuth；并发切换不能迟到断开新 workspace 的连接。
  const ready = (previous?.ready ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      for (const name of Object.keys(await raw.status())) {
        if (controller.signal.aborted) return;
        await raw.disconnectServer(name);
      }
    });
  settingsPorts.set(raw, { workspaceKey, port, controller, ready });
  try {
    await ready;
  } catch (error) {
    // 清理失败不缓存永久 rejected 的 gate；只撤销自己，不能删除已接管的新目标。
    controller.abort();
    if (settingsPorts.get(raw)?.port === port) settingsPorts.delete(raw);
    throw error;
  }
  return port;
}

/** 按声明摘要保存工作区信任决定，已生效的决定不因个别会话刷新失败而回滚。 */
export async function setWorkspaceMcpTrust(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
): Promise<ZCodeWorkspaceMcpTrustResult> {
  const params = parseParams(zcodeWorkspaceMcpTrustParamsSchema, rawParams);
  try {
    await createWorkspaceMcpTrust({
      workingDirectory: params.workspace.workspacePath,
      workspaceIdentity: params.workspace.workspaceIdentity,
      env: context.deps.env,
    }).decide(params.serverName, params.declarationDigest, params.trusted);
    // 与 Hooks 一样按 workspace 通知活跃会话；不能把已落盘的决定误报为授权失败。
    const refreshes = await Promise.allSettled(
      [...context.sessions.values()]
        .filter((record) => record.workspace.workspaceKey === params.workspace.workspaceKey)
        .map((record) => record.app.reloadWorkspaceMcpTrust?.()),
    );
    if (refreshes.some((result) => result.status === "rejected")) {
      context.logger?.warn("MCP trust admission refresh failed", {
        event: "mcp.trust.admission.refresh.failed",
        workspaceKey: params.workspace.workspaceKey,
      });
    }
    return { accepted: true };
  } catch (error) {
    return {
      accepted: false,
      reasonCode:
        error instanceof Error && error.message === "workspace_mcp_declaration_changed"
          ? "workspace_mcp_declaration_changed"
          : "workspace_mcp_trust_unavailable",
    };
  }
}
