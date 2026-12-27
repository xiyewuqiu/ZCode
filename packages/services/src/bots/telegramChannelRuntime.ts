import type { BotConfig, BotProviderCallbackResult } from "@zcode/shared";
import type { BotProviderAdapter } from "./providers/types.js";
import {
  fetchBotProvider,
  fetchBotProviderJson,
} from "./providers/providerRequest.js";
import {
  acquireTelegramPollingLock,
  assertBotCallbackSucceeded,
  BOT_RUNTIME_LOCK_RETRY_MS,
  createBotChannelRuntime,
  getBotPollingRetryDelayMs,
  type BotChannelRuntimeDeps,
  waitFor,
} from "./channelRuntime.js";

interface TelegramGetUpdatesResponse {
  ok: boolean;
  result?: unknown[];
  description?: string;
}

// Telegram 服务端长轮询最多等待 25 秒；客户端额外预留传输时间，但必须覆盖响应体读取，
// 避免半开连接永久占用 polling lock，导致配置刷新无法接管 runtime。
const TELEGRAM_LONG_POLL_REQUEST_TIMEOUT_MS = 40_000;

interface TelegramChannelRuntimeDeps extends BotChannelRuntimeDeps {
  telegramProvider: BotProviderAdapter | null;
  readTelegramOffset(botId: string): Promise<number | undefined>;
  writeTelegramOffset(botId: string, offset: number): Promise<void>;
  processProviderCallback(
    provider: "telegram",
    payload: unknown,
  ): Promise<BotProviderCallbackResult>;
  acquirePollingLock?: typeof acquireTelegramPollingLock;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createTelegramChannelRuntime(deps: TelegramChannelRuntimeDeps) {
  async function syncCommands(bot: BotConfig): Promise<void> {
    if (deps.runBackgroundTasks === false) {
      // 修复原因：desktop-attached 远端不拥有 Telegram runtime；
      // 删除或禁用 bot 时也不能为了清命令访问第三方 API。
      return;
    }
    await deps.telegramProvider?.syncCommands?.(bot).catch((error: unknown) => {
      deps.logger.warn(
        undefined,
        `sync Telegram commands failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async function pollBot(bot: BotConfig, signal: AbortSignal): Promise<void> {
    const token = bot.credentialRef
      ? await deps.credentialService.load(bot.credentialRef)
      : null;
    if (!token?.trim()) {
      deps.statusSink.setRuntimeStatus({
        botId: bot.id,
        provider: "telegram",
        status: "error",
        messageId: "bots.runtime.telegramTokenMissing",
        message: "Telegram bot token is missing.",
      });
      return;
    }

    let consecutiveFailures = 0;
    while (!signal.aborted) {
      let lock: Awaited<ReturnType<typeof acquireTelegramPollingLock>>;
      try {
        lock = await (deps.acquirePollingLock ?? acquireTelegramPollingLock)(
          token,
          bot.id,
        );
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        // Bugfix: 锁目录/rename 的瞬时 I/O 异常发生在轮询 try 之外时会终止后台 Promise。
        // 锁也是 runtime 生命周期的一部分，必须可观测、可取消地退避重试。
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "error",
          message: `Telegram polling lock failed: ${error instanceof Error ? error.message : String(error)}`,
          offset: await deps.readTelegramOffset(bot.id),
        });
        await waitFor(5_000, signal);
        continue;
      }
      if (!lock) {
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "idle",
          messageId: "bots.runtime.telegramLongPollingHandledElsewhere",
          message: "Telegram long polling is handled by another ZCode window.",
          offset: await deps.readTelegramOffset(bot.id),
        });
        await waitFor(BOT_RUNTIME_LOCK_RETRY_MS, signal);
        continue;
      }
      try {
        try {
          await fetchBotProvider(
            `https://api.telegram.org/bot${token}/deleteWebhook`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ drop_pending_updates: false }),
              signal,
            },
          );
        } catch {
          if (signal.aborted) {
            return;
          }
        }
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "polling",
          // 修复：运行状态会直接展示到 UI。补充 messageId，让前端按当前语言渲染，message 仅作为旧版本兜底。
          message: "Telegram long polling is running.",
          messageId: "bots.runtime.telegramLongPollingRunning",
          offset: await deps.readTelegramOffset(bot.id),
        });

        while (!signal.aborted) {
          const offset = await deps.readTelegramOffset(bot.id);
          const response =
            await fetchBotProviderJson<TelegramGetUpdatesResponse>(
              `https://api.telegram.org/bot${token}/getUpdates`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  timeout: 25,
                  ...(offset !== undefined ? { offset } : {}),
                  allowed_updates: ["message", "callback_query"],
                }),
                signal,
              },
              TELEGRAM_LONG_POLL_REQUEST_TIMEOUT_MS,
            );
          if (!response.ok) {
            deps.statusSink.setRuntimeStatus({
              botId: bot.id,
              provider: "telegram",
              status: "error",
              message:
                response.status === 409
                  ? "Telegram token is already used by another polling client."
                  : `Telegram getUpdates failed: HTTP ${response.status}`,
              offset,
            });
            await waitFor(response.status === 409 ? 10_000 : 5_000, signal);
            continue;
          }
          const payload = response.payload;
          if (payload?.ok !== true || !Array.isArray(payload.result)) {
            deps.statusSink.setRuntimeStatus({
              botId: bot.id,
              provider: "telegram",
              status: "error",
              message:
                payload?.description ??
                "Telegram getUpdates returned an invalid response.",
              offset,
            });
            await waitFor(5_000, signal);
            continue;
          }
          if (signal.aborted) {
            return;
          }
          for (const update of payload.result) {
            if (signal.aborted) {
              return;
            }
            const updateId =
              isRecord(update) && typeof update.update_id === "number"
                ? update.update_id
                : null;
            const callbackResult = await deps.processProviderCallback("telegram", {
              botId: bot.id,
              update,
            });
            assertBotCallbackSucceeded("Telegram", callbackResult);
            if (updateId !== null) {
              // Bugfix: offset 是 Telegram 外部队列的消费确认点。业务回调失败前推进会让
              // 用户消息、权限和 elicitation 响应永久跳过；成功后逐条提交才能安全重试。
              await deps.writeTelegramOffset(bot.id, updateId + 1);
            }
          }
          consecutiveFailures = 0;
          deps.statusSink.setRuntimeStatus({
            botId: bot.id,
            provider: "telegram",
            status: "polling",
            // 修复：运行状态会直接展示到 UI。补充 messageId，让前端按当前语言渲染，message 仅作为旧版本兜底。
            message: "Telegram long polling is running.",
            messageId: "bots.runtime.telegramLongPollingRunning",
            offset: await deps.readTelegramOffset(bot.id),
          });
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        consecutiveFailures += 1;
        const retryDelayMs = getBotPollingRetryDelayMs(consecutiveFailures);
        // Bugfix：回调或 offset 提交失败原来连错误都丢弃，并每 5 秒无限重试同一 update；
        // 与微信同一缺陷。失败必须写日志，并按退避降低重试频率。
        deps.logger.warn(
          undefined,
          `telegram polling failed bot=${bot.id} failures=${consecutiveFailures} retryInMs=${retryDelayMs}: ${error instanceof Error ? error.message : String(error)}`,
        );
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "error",
          messageId: "bots.runtime.telegramPollingFailedRetrying",
          message: "Telegram polling failed; retrying.",
          offset: await deps.readTelegramOffset(bot.id),
        });
        await waitFor(retryDelayMs, signal);
      } finally {
        await lock.release().catch((error: unknown) => {
          deps.logger.debug(
            undefined,
            `release Telegram polling lock failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
  }

  const { stop, ...runtime } = createBotChannelRuntime(deps, {
    kind: "telegram",
    label: "Telegram polling",
    starting: {
      messageId: "bots.runtime.telegramLongPollingStarting",
      message: "Telegram long polling is starting.",
    },
    stopped: {
      messageId: "bots.runtime.telegramLongPollingStopped",
      message: "Telegram long polling is stopped.",
    },
    syncCommands,
    run(bot, signal) {
      return pollBot(bot, signal).catch((error: unknown) => {
        // Telegram 后台轮询的最终异常由原渠道记录，不能升级为 Host 未处理的 rejection。
        deps.logger.warn(
          undefined,
          `Telegram polling stopped unexpectedly bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
  });
  return { ...runtime, stopPolling: stop, syncCommands };
}
