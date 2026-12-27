import type { BotConfig, BotProvider, BotProviderCallbackResult } from "@zcode/shared";
import { startFeishuBotWebSocket, type FeishuWebSocketClient } from "./providers/feishuProvider.js";
import {
  acquireFeishuWebSocketLock,
  assertBotCallbackSucceeded,
  BOT_RUNTIME_LOCK_RETRY_MS,
  createBotChannelRuntime,
  type BotChannelRuntimeDeps,
  waitFor,
  waitForAbort,
} from "./channelRuntime.js";

interface FeishuChannelRuntimeDeps extends BotChannelRuntimeDeps {
  onConnectionInvalidated?(botId: string): void;
  summarizeCallbackPayload(payload: unknown): string;
  processProviderCallback(
    provider: BotProvider,
    payload: unknown,
  ): Promise<BotProviderCallbackResult>;
  acquireWebSocketLock?: typeof acquireFeishuWebSocketLock;
  startWebSocket?: typeof startFeishuBotWebSocket;
}

export function createFeishuChannelRuntime(deps: FeishuChannelRuntimeDeps) {
  async function runBot(bot: BotConfig, signal: AbortSignal): Promise<void> {
    let client: FeishuWebSocketClient | null = null;
    while (!signal.aborted) {
      let lock: Awaited<ReturnType<typeof acquireFeishuWebSocketLock>>;
      try {
        lock = await (deps.acquireWebSocketLock ?? acquireFeishuWebSocketLock)(bot);
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        // Bugfix: runtime 停止或锁目录异常时，锁文件创建可能在进入连接 try 块前失败。
        // 必须把 acquire 纳入可恢复循环，否则多窗口关闭会留下未处理 rejection。
        deps.logger.warn(
          undefined,
          `acquire Feishu WebSocket lock failed bot=${bot.id}: ${error instanceof Error ? `${error.message}${"code" in error && typeof error.code === "string" ? ` code=${error.code}` : ""}` : String(error)}`,
        );
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: bot.provider,
          status: "error",
          message: `Feishu WebSocket lock failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        await waitFor(5_000, signal);
        continue;
      }
      if (!lock) {
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: bot.provider,
          status: "idle",
          message: "Feishu WebSocket is handled by another ZCode window.",
        });
        await waitFor(BOT_RUNTIME_LOCK_RETRY_MS, signal);
        continue;
      }
      let retryAfterError = false;
      try {
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: bot.provider,
          status: "connected",
          messageId: "bots.runtime.feishuWebSocketConnecting",
          message: "Feishu WebSocket is connecting.",
        });
        deps.onConnectionInvalidated?.(bot.id);
        client = await (deps.startWebSocket ?? startFeishuBotWebSocket)({
          bot,
          signal,
          onConnectionStateChange: (state) => {
            if (state === "reconnecting") deps.onConnectionInvalidated?.(bot.id);
            deps.statusSink.setRuntimeStatus({
              botId: bot.id,
              provider: bot.provider,
              status: "connected",
              message:
                state === "reconnecting"
                  ? "Feishu WebSocket is reconnecting."
                  : "Feishu WebSocket is running.",
              messageId:
                state === "reconnecting"
                  ? "bots.runtime.feishuWebSocketConnecting"
                  : "bots.runtime.feishuWebSocketRunning",
            });
          },
          deps: {
            loadCredential: (key) => deps.credentialService.load(key),
          },
          onPayload: async (payload) => {
            if (signal.aborted) {
              return;
            }
            deps.logger.debug(
              undefined,
              `feishu websocket payload bot=${bot.id} ${deps.summarizeCallbackPayload(payload)}`,
            );
            const callbackResult = await deps.processProviderCallback(bot.provider, payload);
            assertBotCallbackSucceeded(bot.provider === "lark" ? "Lark" : "Feishu", callbackResult);
            return callbackResult.replies[0];
          },
        });
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: bot.provider,
          status: "connected",
          // 修复：运行状态会直接展示到 UI。补充 messageId，让前端按当前语言渲染，message 仅作为旧版本兜底。
          message: "Feishu WebSocket is running.",
          messageId: "bots.runtime.feishuWebSocketRunning",
        });
        // Bugfix：首次 ready 不是长连接生命周期终点。SDK 重连耗尽必须进入 catch，
        // 才能更新错误状态、关闭 client、释放跨窗口锁并进入外层恢复循环。
        await Promise.race([
          waitForAbort(signal),
          client.terminated ?? new Promise<void>(() => undefined),
        ]);
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: bot.provider,
          status: "error",
          message: `Feishu WebSocket failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        retryAfterError = true;
      } finally {
        if (client) {
          try {
            client.close();
          } catch (error) {
            deps.logger.debug(
              undefined,
              `close Feishu WebSocket failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          client = null;
        }
        await lock.release().catch((error: unknown) => {
          deps.logger.warn(
            undefined,
            `release Feishu WebSocket lock failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
      // 修复原因：重试退避不能占着旧 client 和跨窗口锁等待，必须先完整清理资源。
      if (retryAfterError) {
        await waitFor(5_000, signal);
      }
    }
  }

  const { stop, ...runtime } = createBotChannelRuntime(deps, {
    kind: "feishu",
    label: "Feishu WebSocket",
    starting: {
      messageId: "bots.runtime.feishuWebSocketStarting",
      message: "Feishu WebSocket is starting.",
    },
    stopped: {
      messageId: "bots.runtime.feishuWebSocketStopped",
      message: "Feishu WebSocket is stopped.",
    },
    run: runBot,
  });
  return { ...runtime, stopWebSocket: stop };
}
