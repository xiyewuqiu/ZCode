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
    // 设置页的本地 MCP 列表由 desktop main 解析 `.zcode` / `.agents` fallback，
    // session runtime 也使用这批 params.mcpServers。mcp/list 不能再只靠 agent createConfig，
    // 否则 `.agents` fallback 行会缺少 status snapshot 并被 UI 误标红。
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
    // 只读轮询曾接管共享 lease，取消其他工作区的 OAuth；仅显式连接允许切换 owner。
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
  // claim 覆盖**整个请求**：从连接开始到状态读取结束。
  //
  // 为什么必须这么宽：pool 是「先把 server 记进 lease 的 leased 表，再 await 握手」，
  // 所以握手中和随后读状态期间 `status()` 都能看到它们。上一个请求到点的释放定时器
  // 若在这段窗口内点火，会把正在连接的 server 断掉；OAuth 场景更糟——closeEntry
  // 会 abort 授权信号，直接把用户的浏览器授权流程杀掉。
  if (mcpPort && context.deps.mcpPort) claimSettingsLease(context.deps.mcpPort);
  try {
    if (mcpPort) {
      // OAuth 轮询已由 mode=status 隔离；默认/connect 必须继续执行 replace 收敛，
      // 否则任一 server 待授权时，配置新增/删除和 stale MCP 清理都会被跳过。
      // 默认/connect 模式服务的是设置页刷新这类"重新探测"诉求，而 mcpPort 是进程级
      // `protocol-settings` lease；不带 revalidate 时连接池会直接复用旧 entry 并返回陈旧快照，
      // 停掉的 HTTP MCP 会永远显示已连接（由 adapter 统一校验与恢复）。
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
          // OAuth 授权可能弹窗停留很久；连接真正结束后才允许归还引用，
          // 否则会把用户正在授权的 server 从连接池里摘掉。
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
    // 设置页请求本身是"重新探测"的一次性动作，不是常驻订阅。
    // 归还引用后，池子会在 DEFAULT_IDLE_GRACE_MS 之后回收这些 server
    // （前提是没有任何会话租约同时持有它们）。
    //
    // 放在 finally 而不是正常路径末尾：连接抛错时 pool 可能已经为部分 server
    // 登记了引用（`Promise.all` 里前几个成功后整批 reject），不调度释放就等于
    // 永久钉住——这正是本次要修的泄漏本身。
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

/**
 * 设置页用完连接后，等多久把引用还回连接池。
 *
 * 为什么必须有这一层：`protocol-settings` 是一个**进程级** lease，
 * 从 `acquireLease` 到进程退出都不释放。连接池的空闲回收判定是
 * `entry.refs.size === 0`，所以只要这个 lease 持有过某个 server，
 * 回收定时器就永远不会被 arm —— 实测 5 个插件 MCP 宿主进程
 * （documents/presentations/spreadsheets/pdf/zcode-site，合计约 150MB）
 * 会焊死在进程表里，用户什么都不做也一直占着。
 *
 * 取 60s：比连接池的 DEFAULT_IDLE_GRACE_MS(30s) 长，保留「连续刷新设置页
 * 不重连」的收益；超过这个窗口没有新请求，就认为设置页不再需要这些连接。
 */
const SETTINGS_LEASE_IDLE_RELEASE_MS = 60_000;

/**
 * 空闲释放窗口的生效值。
 *
 * 默认 60s；测试或排障可用 `ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS` 覆盖。
 * 需要这个覆盖点而不是只依赖 fake timers：`listMcpServers` 内部的
 * `waitForOAuthAuthorizationSnapshot` 用真实 `delay()` 轮询（最长 5s），
 * 在 fake timers 下 `Date.now()` 与定时器都被冻结，轮询会永远不返回。
 */
function resolveSettingsLeaseIdleReleaseMs(
  env: Readonly<Record<string, string | undefined>>,
): number {
  const raw = env.ZCODE_MCP_SETTINGS_LEASE_IDLE_RELEASE_MS?.trim();
  if (!raw) return SETTINGS_LEASE_IDLE_RELEASE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : SETTINGS_LEASE_IDLE_RELEASE_MS;
}

/**
 * 每个进程级 lease 的挂起释放定时器与代际号。
 *
 * 代际号用来防一个真实竞态：定时器到点后 `releaseSettingsLease` 内部要
 * `await raw.status()`，这段时间里新请求可能已经重新连上 server。若不加代际判断，
 * 旧定时器会把新连接一起断掉——用户会看到设置页明明刚连上却立刻变回未连接。
 * 每次 `scheduleSettingsLeaseRelease` 递增代际，释放动作在 await 之后比对，
 * 发现自己已过期就放弃。
 */
const settingsReleaseState = new WeakMap<
  McpPort,
  { timer: ReturnType<typeof setTimeout>; generation: number }
>();

/**
 * 放弃设置页租约对已连接 server 的引用。
 *
 * 只调 `disconnectServer`（等价于池内 release），**不关闭 lease 本身**：
 * lease 仍是进程级单例，后续设置页请求可以继续复用它，只是不再把
 * 所有 server 钉在连接上。若此时尚有会话租约持有同一 workspace 隔离的
 * entry，`refs.size` 仍 > 0，连接不会被误关——这正是池子原本的语义。
 *
 * 清理写法与 `settingsPort()` 的 workspace 切换分支（`raw.status()` +
 * `raw.disconnectServer()`）保持一致：都用进程级 raw lease，不用 guard 代理，
 * 因为断开动作必须作用在真实连接上，而 guard 只是 workspace 信任的准入层。
 */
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
  // await 期间可能有新请求重新调度并递增代际：此时本次释放已过期，
  // 继续断开会误伤新连上的 server。
  if (settingsReleaseState.get(raw)?.generation !== generation) return;

  // 逐个释放：单个 server 失败不能让其余的继续钉住——
  // 那正好会重新制造本函数要修的泄漏。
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

  // 缓存失效：下次请求重新走 settingsPort 分支，workspaceKey 切换语义保持不变。
  // 必须先 abort 旧 guard，再删除缓存项。
  //
  // 为什么不能只 delete：`settingsPort()` 靠 `previous?.controller.abort()` 让旧
  // guard 失效，防止它继续向共享 lease 写入连接。直接删掉缓存项会让那次 abort
  // 变成 no-op，旧 guard 的 `isClosed()` 永远为 false，仍持有它的请求可以绕过
  // 新 owner 继续连接。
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

/**
 * 声明「本请求正在使用该租约」——必须在开始连接**之前**调用。
 *
 * 为什么不能只在请求结束后调度：`pool.connectServer` 是**先**把 server 记进
 * lease 的 `leased` 表（pool.ts:322），**再** `await wait(adapter.connectServer(...))`
 * （pool.ts:346）。所以一个慢握手或 OAuth 授权进行中时，`raw.status()` 已经能看到
 * 这些 server 了。若上一个请求的定时器恰好在此时到点，`releaseSettingsLease`
 * 会把正在连接的 server 一起断掉——OAuth 场景下更糟：`closeEntry` 会 abort
 * `record.abortController`，直接把用户的浏览器授权流程杀掉。
 *
 * 这里在连接前取消挂起定时器并递增代际，让任何在飞的释放动作在 await 之后
 * 发现自己已过期而放弃。
 */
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
