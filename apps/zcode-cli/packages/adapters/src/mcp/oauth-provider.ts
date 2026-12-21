import type { FetchLike, AuthProvider } from "@modelcontextprotocol/client";
import type { Logger, McpOAuthConfig } from "@zcode/contracts";
import type { SharedZCodeCredentialStore } from "../auth/shared-credentials.js";
import { isCanonicalTokenNearExpiry, loadCredentialPair } from "./oauth-credentials.js";
import { createInteractiveAuthorizationRequiredError } from "./oauth-errors.js";
import { refreshMcpOAuthTokensUnderLock } from "./oauth-refresh.js";

type McpAuthorizationCodeOAuthConfig = Extract<McpOAuthConfig, { type: "authorization_code" }>;

export interface CreateMcpOAuthTokenProviderInput {
  config: McpAuthorizationCodeOAuthConfig;
  credentialStore: SharedZCodeCredentialStore;
  fetchFn?: FetchLike;
  keyPrefix: string;
  logger?: Logger;
  serverName: string;
  serverUrl: string;
}

/**
 * Phase 1 运行期 AuthProvider。
 *
 * 只实现 `token()` 与 `onUnauthorized()`，**不是** `OAuthClientProvider`：transport 的
 * `isOAuthClientProvider()` 判定因此为 false，`_oauthProvider` 保持为空
 * （client@2.0.0 `index.mjs:4977-4980`），于是：
 *
 * - 建连不做 discovery、不做 DCR、不开 callback listener；
 * - 401 只调用我们的 `onUnauthorized()` 并自动重试一次，SDK 的 `auth()` 完全不参与，
 *   所有 refresh 都被强制汇入我们的跨进程单飞锁。
 *
 * 绝不要把 `OAuthClientProvider` 传给运行期 transport：它会被 `adaptOAuthProvider` 包裹，
 * 401 走 SDK 的 `handleOAuthUnauthorized()` → `auth()`，绕过 refresh 锁，并发刷新问题立即复发。
 */
export function createMcpOAuthTokenProvider(
  input: CreateMcpOAuthTokenProviderInput,
): AuthProvider {
  const refreshInput = {
    credentialStore: input.credentialStore,
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    keyPrefix: input.keyPrefix,
    ...(input.logger ? { logger: input.logger } : {}),
    serverName: input.serverName,
    serverUrl: input.serverUrl,
    ...(input.config.clientId ? { staticClientId: input.config.clientId } : {}),
  };

  return {
    async token(): Promise<string | undefined> {
      const pair = await loadCredentialPair(input.credentialStore, input.keyPrefix);
      // 没有 token 时返回 undefined：请求照发、拿到 401，再由 onUnauthorized 统一分类。
      if (!pair?.tokens) return undefined;
      if (!isCanonicalTokenNearExpiry(pair)) return pair.tokens.access_token;
      // 临期主动刷新。没有 refresh token 就直接用现值撑到 401，不虚构刷新。
      if (!pair.tokens.refresh_token) return pair.tokens.access_token;
      // 修复原因（2026-12-21）：把本次读到的快照作为刷新基线传给锁。锁内函数自己再读一次会
      // 引入 ABA 窗口（另一进程在两次读之间发布新 generation），导致跨进程重复刷新。
      return await refreshMcpOAuthTokensUnderLock({
        ...refreshInput,
        observedPair: pair,
        reactive: false,
      });
    },

    async onUnauthorized(): Promise<void> {
      const pair = await loadCredentialPair(input.credentialStore, input.keyPrefix);
      if (!pair?.tokens?.refresh_token) {
        // 修复原因（2026-12-22）：把「此刻读到的 generation」作为交互授权基线传给 Phase 2。
        // 没有它，Phase 2 会在自己入口重读，把另一进程在此之后发布的凭据当成自己的基线，
        // 于是判定「未换代」并重复 fresh DCR + 授权（跨进程 E2E 的两个 authorization URL）。
        throw createInteractiveAuthorizationRequiredError({
          observedGeneration: pair?.generation ?? null,
          reason: pair?.tokens ? "no_refresh_token" : "no_credentials",
          serverName: input.serverName,
        });
      }
      // 契约是「让下一次 token() 返回可用 token」，返回值本身被 SDK 忽略；刷新结果已发布到
      // canonical，下一次 token() 会重新读取。
      // 修复原因（2026-12-21）：同上，基线必须用本次读取的快照，不能在锁外重新读。
      await refreshMcpOAuthTokensUnderLock({
        ...refreshInput,
        observedPair: pair,
        reactive: true,
      });
    },
  };
}
