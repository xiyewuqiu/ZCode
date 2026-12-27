import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  isFeishuBotProvider,
  type BotConfig,
  type BotProviderCallbackResult,
  type BotRuntimeInfo,
  type BotsConfigFile,
} from "@zcode/shared";
import type { ICredentialService } from "../credential/credential.js";
import { getAppConfigDir } from "../paths.js";

export const BOT_RUNTIME_LOCK_RETRY_MS = 10_000;
export const BOT_RUNTIME_LOCK_LEASE_MS = 30_000;
const BOT_RUNTIME_LOCK_HEARTBEAT_MS = 10_000;
const BOT_RUNTIME_LOCK_CLEANUP_RETRY_DELAYS_MS = [100, 250, 500] as const;
const BOT_POLLING_RETRY_BASE_MS = 5_000;
const BOT_POLLING_RETRY_MAX_MS = 5 * 60_000;

interface BotRuntimeLogger {
  debug(traceId: string | undefined, message: string): void;
  info(traceId: string | undefined, message: string): void;
  warn(traceId: string | undefined, message: string): void;
}

interface BotRuntimeStatusSink {
  getRuntimeStatus(botId: string): BotRuntimeInfo | undefined;
  setRuntimeStatus(status: BotRuntimeInfo): void;
}

export interface BotChannelRuntimeDeps {
  runBackgroundTasks?: boolean;
  credentialService: ICredentialService;
  logger: BotRuntimeLogger;
  statusSink: BotRuntimeStatusSink;
  ensureBotStorageMigrated(): Promise<void>;
  readConfig(): Promise<BotsConfigFile>;
}

interface BotChannel {
  kind: "telegram" | "weixin" | "feishu";
  label: string;
  starting: Pick<BotRuntimeInfo, "messageId" | "message">;
  stopped: Pick<BotRuntimeInfo, "messageId" | "message">;
  syncCommands?(bot: BotConfig): Promise<void>;
  run(bot: BotConfig, signal: AbortSignal): Promise<void>;
}

interface RuntimeEntry {
  controller: AbortController;
  fingerprint: string;
  done: Promise<void>;
}

export function assertBotCallbackSucceeded(
  provider: string,
  result: BotProviderCallbackResult,
): void {
  if (result.ok) {
    return;
  }
  // Bugfix: provider callback 以返回值表达可恢复的业务失败，不一定 reject。
  // 外部消费游标只能在 ok=true 后提交，否则瞬时失败会被错误确认并永久丢消息。
  throw new Error(`${provider} callback failed: status=${result.status ?? "unknown"}`);
}

/** 轮询连续失败的重试间隔：第 1 次 5 秒，之后每次翻倍，最长 5 分钟。 */
export function getBotPollingRetryDelayMs(consecutiveFailures: number): number {
  return Math.min(
    BOT_POLLING_RETRY_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1),
    BOT_POLLING_RETRY_MAX_MS,
  );
}

function createLatestRuntimeRefreshQueue() {
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();

  return {
    enqueue(reconcile: (isLatest: () => boolean) => Promise<void>): Promise<void> {
      const currentGeneration = ++generation;
      const result = queue
        .catch(() => undefined)
        .then(() => reconcile(() => currentGeneration === generation));
      // Bugfix: 配置保存会连续触发 fire-and-forget refresh。串行队列既要让后一轮等待
      // 前一轮释放连接，又不能因前一轮失败永久阻断后续最新配置。
      queue = result.catch(() => undefined);
      return result;
    },
    invalidate(): void {
      generation += 1;
    },
  };
}

/** 每个渠道实例独占原有的运行表和刷新队列；协议循环仍负责持锁、提交游标和释放锁。 */
export function createBotChannelRuntime(deps: BotChannelRuntimeDeps, channel: BotChannel) {
  const runtimes = new Map<string, RuntimeEntry>();
  const refreshQueue = createLatestRuntimeRefreshQueue();
  const isWebSocket = channel.kind === "feishu";
  const runningStatus = isWebSocket ? "connected" : "polling";

  function matches(bot: BotConfig): boolean {
    return isWebSocket ? isFeishuBotProvider(bot.provider) : bot.provider === channel.kind;
  }

  function isActive(bot: BotConfig): boolean {
    return matches(bot) && bot.enabled && !!bot.credentialRef && (!isWebSocket || !!bot.feishuAppId);
  }

  async function getConnectionFingerprint(bot: BotConfig): Promise<string> {
    const credential = bot.credentialRef
      ? await deps.credentialService.load(bot.credentialRef)
      : null;
    // 飞书和 Lark 共享连接代码，但域名、App ID 和凭据都属于连接身份。
    const parts = [
      bot.provider,
      ...(isWebSocket ? [bot.feishuAppId ?? ""] : []),
      bot.credentialRef ?? "",
      credential ?? "",
    ];
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  }

  async function stop(botId: string): Promise<void> {
    const runtime = runtimes.get(botId);
    if (runtime) {
      runtime.controller.abort();
      await runtime.done;
      if (runtimes.get(botId) === runtime) runtimes.delete(botId);
    }
    const previous = deps.statusSink.getRuntimeStatus(botId);
    if (previous) {
      deps.statusSink.setRuntimeStatus({ ...previous, status: "idle", ...channel.stopped });
    }
  }

  function start(bot: BotConfig, fingerprint: string): void {
    if (runtimes.has(bot.id)) return;
    const controller = new AbortController();
    deps.statusSink.setRuntimeStatus({
      botId: bot.id,
      provider: isWebSocket ? bot.provider : channel.kind,
      status: runningStatus,
      ...channel.starting,
    });
    const runtime: RuntimeEntry = { controller, fingerprint, done: Promise.resolve() };
    runtime.done = channel.run(bot, controller.signal).finally(() => {
      if (runtimes.get(bot.id) !== runtime) return;
      runtimes.delete(bot.id);
      const previous = deps.statusSink.getRuntimeStatus(bot.id);
      if (previous?.status === runningStatus) {
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: isWebSocket ? bot.provider : channel.kind,
          status: "idle",
          ...channel.stopped,
          ...(channel.kind === "telegram" ? { offset: previous.offset } : {}),
        });
      }
    });
    runtimes.set(bot.id, runtime);
  }

  async function reconcile(config: BotsConfigFile | undefined, isLatest: () => boolean): Promise<void> {
    // 轮询游标写入 bot-state.v3.json，必须先等共享存储初始化完成。
    await deps.ensureBotStorageMigrated();
    const currentConfig = config ?? (await deps.readConfig());
    if (!isLatest()) return;
    const activeIds = new Set(currentConfig.bots.filter(isActive).map((bot) => bot.id));
    for (const botId of runtimes.keys()) {
      if (!activeIds.has(botId)) {
        await stop(botId);
        if (!isLatest()) return;
      }
    }
    for (const bot of currentConfig.bots) {
      if (isActive(bot)) {
        if (channel.syncCommands) {
          await channel.syncCommands(bot);
          if (!isLatest()) return;
        }
        const fingerprint = await getConnectionFingerprint(bot);
        if (!isLatest()) return;
        const runtime = runtimes.get(bot.id);
        if (runtime && runtime.fingerprint !== fingerprint) {
          // 同一 Bot 换账号时，先等旧请求退出并释放跨窗口锁，再由最新一轮启动新连接。
          await stop(bot.id);
          if (!isLatest()) return;
        }
        start(bot, fingerprint);
      } else if (matches(bot) && !bot.enabled) {
        if (channel.syncCommands) await channel.syncCommands(bot);
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: isWebSocket ? bot.provider : channel.kind,
          status: "disabled",
          messageId: "bots.runtime.botDisabled",
          message: "Bot is disabled.",
        });
      }
    }
  }

  function refresh(config?: BotsConfigFile): Promise<void> {
    return refreshQueue.enqueue((isLatest) => reconcile(config, isLatest));
  }

  function scheduleRefresh(config?: BotsConfigFile): void {
    // attached remote 只暴露控制面，配置变更也不能启动后台连接。
    if (deps.runBackgroundTasks === false) return;
    void refresh(config).catch((error: unknown) => {
      deps.logger.warn(
        undefined,
        `refresh ${channel.label} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async function dispose(): Promise<void> {
    refreshQueue.invalidate();
    const activeRuntimes = [...runtimes.values()];
    for (const runtime of activeRuntimes) runtime.controller.abort();
    // abort 只发出取消信号；销毁返回前必须等所有协议循环的 finally 释放锁。
    await Promise.allSettled(activeRuntimes.map((runtime) => runtime.done));
    for (const [botId, runtime] of runtimes) {
      if (activeRuntimes.includes(runtime)) runtimes.delete(botId);
    }
  }

  return { dispose, refresh, scheduleRefresh, stop };
}

interface BotRuntimeLockOwner {
  pid: number;
  botId: string;
  nonce: string;
  createdAt: number;
}

interface BotRuntimeLock {
  release(): Promise<void>;
}
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function isBotRuntimeLockConflictError(error: unknown): boolean {
  return (
    isNodeError(error) &&
    (error.code === "EEXIST" ||
      error.code === "ENOTEMPTY" ||
      error.code === "EISDIR" ||
      error.code === "EPERM")
  );
}

function isBotRuntimeLockCleanupRetryable(error: unknown): boolean {
  return (
    isNodeError(error) &&
    (error.code === "EPERM" ||
      error.code === "EBUSY" ||
      error.code === "ENOTEMPTY")
  );
}

async function removeBotRuntimeLockPath(lockPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(lockPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const delay = BOT_RUNTIME_LOCK_CLEANUP_RETRY_DELAYS_MS[attempt];
      if (!isBotRuntimeLockCleanupRetryable(error) || delay === undefined) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

function getBotRuntimeLockPath(namespace: string, lockKey: string): string {
  const lockHash = createHash("sha256").update(lockKey.trim()).digest("hex");
  return join(getAppConfigDir(), "bots-runtime-locks", namespace, `${lockHash}.lock`);
}

async function readBotRuntimeLockOwner(lockPath: string): Promise<BotRuntimeLockOwner | null> {
  try {
    const raw = JSON.parse(
      await readFile(join(lockPath, "owner.json"), "utf-8"),
    ) as Partial<BotRuntimeLockOwner>;
    return typeof raw.pid === "number" &&
      typeof raw.botId === "string" &&
      typeof raw.nonce === "string"
      ? {
          pid: raw.pid,
          botId: raw.botId,
          nonce: raw.nonce,
          createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
        }
      : null;
  } catch {
    return null;
  }
}

async function readBotRuntimeLockLeaseAt(lockPath: string, nonce: string): Promise<number> {
  try {
    return (await stat(join(lockPath, `lease-${nonce}`))).mtimeMs;
  } catch {
    return 0;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "EPERM";
  }
}

async function acquireBotRuntimeLock(
  namespace: string,
  lockKey: string,
  botId: string,
): Promise<BotRuntimeLock | null> {
  const lockPath = getBotRuntimeLockPath(namespace, lockKey);
  const owner: BotRuntimeLockOwner = {
    pid: process.pid,
    botId,
    nonce: randomBytes(8).toString("hex"),
    createdAt: Date.now(),
  };
  const leasePath = join(lockPath, `lease-${owner.nonce}`);
  await mkdir(dirname(lockPath), {
    recursive: true,
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pendingLockPath = `${lockPath}.${owner.nonce}.pending`;
    try {
      // Bugfix: 锁目录和 owner 文件必须作为一个完整状态对外可见。
      // 先在唯一临时目录写完 owner，再原子 rename，避免竞争者把尚未初始化完成的锁误判为 stale。
      await mkdir(pendingLockPath);
      await writeFile(join(pendingLockPath, "owner.json"), `${JSON.stringify(owner)}\n`);
      await writeFile(join(pendingLockPath, `lease-${owner.nonce}`), "");
      try {
        await rename(pendingLockPath, lockPath);
      } catch (error) {
        // Bugfix：Windows 将临时锁目录 rename 到已存在锁目录时返回 EPERM；这里只把 rename 冲突当作锁竞争，
        // 避免把 mkdir/writeFile 的权限错误误判为可接管锁。
        if (!isBotRuntimeLockConflictError(error)) {
          throw error;
        }
        // EPERM 也可能只是目录权限错误；只有正式锁路径确实存在时，才进入冲突接管分支。
        if (!(await stat(lockPath).catch(() => undefined))) {
          throw error;
        }
        const currentOwner = await readBotRuntimeLockOwner(lockPath);
        if (currentOwner) {
          const leaseAt = await readBotRuntimeLockLeaseAt(
            lockPath,
            currentOwner.nonce,
          );
          const leaseAge = Date.now() - leaseAt;
          if (
            isProcessAlive(currentOwner.pid) &&
            leaseAt > 0 &&
            leaseAge < BOT_RUNTIME_LOCK_LEASE_MS
          ) {
            return null;
          }
        }
        // Bugfix：陈旧目录可能短暂被 Windows 文件句柄占用；有限重试后再放弃，避免静默残留。
        await removeBotRuntimeLockPath(lockPath);
        continue;
      }
      let heartbeatWriting = false;
      const heartbeat = setInterval(() => {
        if (heartbeatWriting) return;
        heartbeatWriting = true;
        const now = new Date();
        void utimes(leasePath, now, now)
          .catch(() => undefined)
          .finally(() => {
            heartbeatWriting = false;
          });
      }, BOT_RUNTIME_LOCK_HEARTBEAT_MS);
      heartbeat.unref();
      return {
        async release() {
          clearInterval(heartbeat);
          const currentOwner = await readBotRuntimeLockOwner(lockPath);
          if (
            currentOwner?.pid === owner.pid &&
            currentOwner.botId === owner.botId &&
            currentOwner.nonce === owner.nonce
          ) {
            await removeBotRuntimeLockPath(lockPath);
          }
        },
      };
    } finally {
      await removeBotRuntimeLockPath(pendingLockPath);
    }
  }
  return null;
}

export async function acquireTelegramPollingLock(
  token: string,
  botId: string,
): Promise<BotRuntimeLock | null> {
  return acquireBotRuntimeLock("telegram-polling", token, botId);
}

export async function acquireWeixinPollingLock(
  token: string,
  botId: string,
): Promise<BotRuntimeLock | null> {
  return acquireBotRuntimeLock("weixin-polling", token, botId);
}

export function acquireFeishuWebSocketLock(
  bot: Pick<BotConfig, "id" | "provider" | "feishuAppId">,
): Promise<BotRuntimeLock | null> {
  return acquireBotRuntimeLock(`${bot.provider}-websocket`, bot.feishuAppId?.trim() ?? "", bot.id);
}

export function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => finish();
    const timeout = setTimeout(finish, ms);
    // Bugfix: runtime 会长期复用同一个 signal；每次等待结束都必须移除监听器，避免重试时持续累积。
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
