import { dirname, join } from "node:path";
import {
  discoverOAuthServerInfo,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  selectResourceURL,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import type { Logger } from "@zcode/contracts";
import { isZCodeFileLockTimeoutError } from "@zcode/shared";
import { withFileLock } from "@zcode/shared/node";
import type { SharedZCodeCredentialStore } from "../auth/shared-credentials.js";
import {
  invalidateCanonicalCredentials,
  loadCredentialPair,
  publishCanonicalCredentials,
  type CredentialPairSnapshot,
} from "./oauth-credentials.js";
import {
  createInteractiveAuthorizationRequiredError,
  createTemporaryRefreshFailureError,
} from "./oauth-errors.js";
import { sanitizeKeyPrefix } from "./oauth-lease.js";
import { loadDiscoveryRecord, saveDiscoveryRecord } from "./oauth-shared.js";

/**
 * refresh 锁的获取预算。
 *
 * 必须覆盖锁内的网络预算（一次 discovery + 一次 token 请求），否则等待者会在 winner 还没
 * 发布结果时就超时。`withFileLock` 的默认值只有 8 秒（privateFilePersistence.ts:9），不够。
 */
const REFRESH_LOCK_MAX_WAIT_MS = 45_000;

export interface RefreshMcpOAuthTokensInput {
  credentialStore: SharedZCodeCredentialStore;
  fetchFn?: FetchLike;
  keyPrefix: string;
  logger?: Logger;
  /**
   * 调用方发起本次刷新时**已经观察到**的 canonical 快照（即 `token()` / `onUnauthorized()`
   * 自己那次读取的结果）。
   *
   * 必填：基线只能由「决定刷新的那次读取」提供。若在这里锁外重新读一次，会制造 ABA 窗口——
   * 另一个进程可能在 caller 决定刷新之后、本次基线读取之前发布新 generation，于是基线已经
   * 是新值，锁内重读看到「generation 未变」而重复刷新，跨进程单飞失效。设为必填也防止未来
   * 调用方漏传时静默退回有竞态的路径。
   */
  observedPair: Pick<CredentialPairSnapshot, "generation">;
  /**
   * reactive = 由 401 的 `onUnauthorized` 触发。
   *
   * 决定网络失败时的语义：proactive（临期主动刷新）可以 fail-soft 返回现值，因为那个 token 还没
   * 被资源服务器拒绝；reactive 不能——它刚被拒绝，返回它必然产生第二次 401 并抛
   * `ClientHttpAuthentication`，还会把临时 AS 故障误判成需要交互授权。
   */
  reactive: boolean;
  serverName: string;
  serverUrl: string;
  /** 静态配置的 clientId。存在时 `invalid_client` 不能靠交互授权自愈。 */
  staticClientId?: string;
}

export interface ResolvedAsMetadata {
  authorizationServerUrl: string;
  metadata?: AuthorizationServerMetadata;
  resource?: URL;
}

/**
 * 在跨进程单飞锁内刷新 access token，返回可用的 access token。
 *
 * 并发刷新问题：多个 CLI 进程共享同一份凭据文件，`withFileLock` 只覆盖凭据读写、不覆盖网络
 * token exchange。access token 过期时各进程并发用同一个 refresh token 刷新，撞授权服务器的
 * rotation reuse-detection，整个 token family 被撤销，最终退化成重新授权。
 */
export async function refreshMcpOAuthTokensUnderLock(
  input: RefreshMcpOAuthTokensInput,
): Promise<string> {
  // 修复原因（2026-12-21）：基线来自 caller 决定刷新时那次读取，不能在锁外再读一次。
  // 跨进程 E2E 的 refreshRequestCount 2/1 就是这条 ABA 窗口：A 读 G0 后决定刷新；B 抢锁写 G1；
  // A 这时才取基线、读到 G1，锁内重读看到「未换代」于是自己也刷新一次，严格 rotation 服务器
  // 收到两次请求。用 caller 的快照做基线后，A 在锁内一定能看到 G1 != G0 并直接复用 winner。
  const observedGeneration = input.observedPair.generation;
  const lockPath = resolveRefreshLockPath(input.credentialStore.filePath, input.keyPrefix);

  try {
    return await withFileLock(lockPath, async () => await refreshLocked(input, observedGeneration), {
      lockMaxWaitMs: REFRESH_LOCK_MAX_WAIT_MS,
    });
  } catch (error) {
    if (!isZCodeFileLockTimeoutError(error)) throw error;
    // 等锁超时不代表刷新失败：winner 可能已经发布结果。先重读，确认换代且有 token 就直接用。
    const current = await loadCredentialPair(input.credentialStore, input.keyPrefix);
    if (current?.tokens && current.generation !== observedGeneration) {
      return current.tokens.access_token;
    }
    throw createTemporaryRefreshFailureError({ cause: error, serverName: input.serverName });
  }
}

async function refreshLocked(
  input: RefreshMcpOAuthTokensInput,
  observedGeneration: string | undefined,
): Promise<string> {
  const current = await loadCredentialPair(input.credentialStore, input.keyPrefix);

  // 合并：等锁期间别人已经刷新过就直接复用，零二次请求。这是 rotation reuse-detection 的关键。
  if (current?.tokens && current.generation !== observedGeneration) {
    return current.tokens.access_token;
  }
  if (!current?.tokens) {
    // generation 变了但 winner 没留下 token（例如它收到 invalid_grant）：不能当成「没有凭据」
    // 静默返回，必须转入交互授权。
    // 修复原因（2026-12-22）：基线取「此刻观察到的快照」，与 §3.3 一致——没有快照就是无凭据，
    // 于是任何随后出现的带 token 换代都算「别人已授权」，不会再重复 DCR。
    throw createInteractiveAuthorizationRequiredError({
      observedGeneration: current?.generation ?? null,
      reason: "no_credentials",
      serverName: input.serverName,
    });
  }
  const refreshToken = current.tokens.refresh_token;
  const clientInformation = current.clientInformation;
  if (!refreshToken || !clientInformation) {
    // 修复原因（2026-12-22）：基线是当前这份「有 token 但没有 refresh token」的快照。
    // 若另一进程随后发布了更新的一代，就说明授权已被别人完成，不必再 DCR 一遍。
    throw createInteractiveAuthorizationRequiredError({
      observedGeneration: current.generation ?? null,
      reason: "no_refresh_token",
      serverName: input.serverName,
    });
  }

  let resolved: ResolvedAsMetadata;
  try {
    resolved = await resolveAsMetadata(input, current);
  } catch (error) {
    // discovery 失败绝不能当作 grant 失效。
    return failSoft(input, current, error);
  }

  try {
    const next = await refreshAuthorization(resolved.authorizationServerUrl, {
      clientInformation,
      refreshToken,
      ...(resolved.metadata ? { metadata: resolved.metadata } : {}),
      ...(resolved.resource ? { resource: resolved.resource } : {}),
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    });
    const published = await publishCanonicalCredentials(input.credentialStore, input.keyPrefix, {
      clientInformation,
      ...(current.issuer ? { issuer: current.issuer } : {}),
      publishedBy: `refresh:${input.keyPrefix}`,
      tokens: next,
    });
    input.logger?.info("MCP OAuth access token refreshed", {
      event: "mcp.oauth.refresh.completed",
      credentialKeyPrefix: input.keyPrefix,
      mcpServerName: input.serverName,
      processId: process.pid,
      publishedGeneration: published.generation.slice(0, 12),
      reactive: input.reactive,
      refreshTokenRotated: next.refresh_token !== refreshToken,
      status: "completed",
    });
    return next.access_token;
  } catch (error) {
    return await handleRefreshFailure(input, current, error);
  }
}

async function handleRefreshFailure(
  input: RefreshMcpOAuthTokensInput,
  current: CredentialPairSnapshot,
  error: unknown,
): Promise<never | string> {
  const oauthErrorCode = error instanceof OAuthError ? error.code : undefined;
  input.logger?.warn("MCP OAuth access token refresh failed", {
    event: "mcp.oauth.refresh.failed",
    credentialKeyPrefix: input.keyPrefix,
    credentialSource: current.source,
    mcpServerName: input.serverName,
    oauthErrorCode,
    processId: process.pid,
    reactive: input.reactive,
    status: "failed",
  });

  if (oauthErrorCode === OAuthErrorCode.InvalidGrant) {
    // 确定性失效：refresh token 已被撤销或过期。CAS 清 tokens、保留 client 作为重新授权种子。
    if (current.raw) {
      await invalidateCanonicalCredentials(
        input.credentialStore,
        input.keyPrefix,
        current.raw,
        "tokens",
      );
    }
    throw createInteractiveAuthorizationRequiredError({
      cause: error,
      // 修复原因（2026-12-22）：刚刚 CAS 掉的这一代就是本次授权基线。若另一进程在此之后
      // 发布了更新的一代，Phase 2 锁内重读会看到换代并直接复用，不再重复 DCR。
      observedGeneration: current.generation ?? null,
      reason: "invalid_grant",
      serverName: input.serverName,
    });
  }

  if (
    oauthErrorCode === OAuthErrorCode.InvalidClient ||
    oauthErrorCode === OAuthErrorCode.UnauthorizedClient
  ) {
    if (input.staticClientId) {
      // 静态配置 client 的 invalid_client 无法靠交互授权自愈：Phase 2 仍会使用同一个 client，
      // 转授权只会形成循环。按配置错误上报。
      throw new Error(
        `MCP server ${input.serverName} OAuth client was rejected by the authorization server (invalid_client). ` +
          `The configured clientId is not usable; fix the MCP oauth configuration.`,
        { cause: error },
      );
    }
    if (current.raw) {
      await invalidateCanonicalCredentials(
        input.credentialStore,
        input.keyPrefix,
        current.raw,
        "all",
      );
    }
    throw createInteractiveAuthorizationRequiredError({
      cause: error,
      // 修复原因（2026-12-22）：同上，整对 CAS 清掉的那一代就是基线。
      observedGeneration: current.generation ?? null,
      reason: "invalid_client",
      serverName: input.serverName,
    });
  }

  return failSoft(input, current, error);
}

/**
 * 非确定性失败（网络、5xx、`server_error`）。
 *
 * proactive 返回现值：token 还没被拒绝，让请求继续走，401 路径保留最终裁决权。
 * reactive 必须抛临时错误：现值刚被拒绝，返回它一定再 401。
 */
function failSoft(
  input: RefreshMcpOAuthTokensInput,
  current: CredentialPairSnapshot,
  error: unknown,
): string {
  if (input.reactive || !current.tokens) {
    throw createTemporaryRefreshFailureError({ cause: error, serverName: input.serverName });
  }
  return current.tokens.access_token;
}

/**
 * 解析授权服务器元数据与经校验的 resource。
 *
 * discovery 记录带 TTL 且与 Phase 2 共用；`resource` 必须求出并带进 refresh 请求（RFC 8707），
 * SDK 自己的 refresh 会传它，我们绕开 `auth()` 后必须自己补上，否则受众绑定丢失。
 */
export async function resolveAsMetadata(
  input: Pick<
    RefreshMcpOAuthTokensInput,
    "credentialStore" | "fetchFn" | "keyPrefix" | "serverUrl"
  >,
  current: Pick<CredentialPairSnapshot, "issuer">,
): Promise<ResolvedAsMetadata> {
  const cached = await loadDiscoveryRecord(input.credentialStore, input.keyPrefix, {
    ...(current.issuer ? { expectedIssuer: current.issuer } : {}),
  });
  const discovered: OAuthDiscoveryState =
    cached ??
    (await discoverOAuthServerInfo(input.serverUrl, {
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    }));
  if (!cached) {
    await saveDiscoveryRecord(input.credentialStore, input.keyPrefix, discovered);
  }

  const resource = await selectResourceURL(
    input.serverUrl,
    // selectResourceURL 只读 provider 的 validateResourceURL；这里没有 provider，传一个空壳即可。
    {} as never,
    discovered.resourceMetadata,
  );
  return {
    authorizationServerUrl: discovered.authorizationServerUrl,
    ...(discovered.authorizationServerMetadata
      ? { metadata: discovered.authorizationServerMetadata }
      : {}),
    ...(resource ? { resource } : {}),
  };
}

/**
 * refresh 锁文件路径。
 *
 * 必须独立于 credentials 文件：锁内会调用 `publishCanonicalCredentials`，后者自己对
 * credentials.json 加锁；同一路径会自重入死锁。basename 只含 hash 与连字符（Windows 文件名
 * 不允许冒号）。
 */
export function resolveRefreshLockPath(credentialsFilePath: string, keyPrefix: string): string {
  return join(dirname(credentialsFilePath), `${sanitizeKeyPrefix(keyPrefix)}.refresh`);
}
