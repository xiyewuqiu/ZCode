import type {
  V4InteractionAnswer,
  V4InteractionRegistrationOptions,
} from "../zcode-protocol-v4/interaction-registry.js";
import {
  PROTOCOL_CLIENT_REQUEST_ERROR_CODES,
  ProtocolRequestError,
  type ZCodeProtocolAgentServerContext,
} from "./server-types.js";

type RaceRegistration = Omit<V4InteractionRegistrationOptions, "fullAccess"> & {
  fullAccess?: (mode: "guarded" | "yolo", signal: AbortSignal, claim: () => boolean) => Promise<void>;
};

function revokedError(reason: "cancelled" | "expired") {
  return reason === "expired"
    ? new ProtocolRequestError(PROTOCOL_CLIENT_REQUEST_ERROR_CODES.timedOut, "Client request timed out")
    : new ProtocolRequestError(PROTOCOL_CLIENT_REQUEST_ERROR_CODES.cancelled, "Client request aborted");
}

/**
 * 先绑定交互，再在恢复就绪且实例仍有效时发反向 RPC。V4 和 RPC 结果都由原登记裁决。
 * 撤销可直接结束等待，不依赖 RPC 响应 abort；完全访问失败重试复用同一次应答认领。
 */
export async function raceClientRequestWithV4Interaction<T>(
  context: ZCodeProtocolAgentServerContext,
  interactionId: string,
  outerSignal: AbortSignal | undefined,
  startRequest: (signal: AbortSignal) => Promise<T>,
  mapAnswer: (answer: V4InteractionAnswer) => T,
  registrationOptions: RaceRegistration,
  onRegistered?: () => void,
  claimResponse?: () => boolean,
): Promise<T> {
  const { fullAccess, signal, ...binding } = registrationOptions;
  const lifetime = signal && outerSignal ? AbortSignal.any([signal, outerSignal]) : signal ?? outerSignal;
  if (lifetime?.aborted) throw revokedError("cancelled");

  const rpc = new AbortController();
  // 正常 V4 胜出只需终止 RPC；撤销、过期或换代才中止授权，不能反向取消工具。
  const grant = fullAccess && new AbortController();
  const result = Promise.withResolvers<{ answer: V4InteractionAnswer } | { value: T }>();
  let legacyFailure: unknown;
  // 先置 false 阻止取消 Hook 期间的同步重入，再缓存首次认领的裁决。
  let claimed: boolean | undefined;
  const claim = () => {
    if (!claimResponse) return true;
    if (claimed === undefined) {
      claimed = false;
      claimed = claimResponse();
    }
    return claimed;
  };
  const finish = (deliver: () => void) => {
    try {
      if (claim()) deliver();
      else result.reject(revokedError("cancelled"));
    } catch (error) {
      result.reject(error);
    }
  };
  const unregister = context.v4Interactions.register(
    interactionId,
    (answer) => {
      finish(() => result.resolve({ answer }));
      rpc.abort();
    },
    {
      ...binding,
      signal: lifetime,
      ...(fullAccess && grant ? { fullAccess: (mode) => fullAccess(mode, grant.signal, claim) } : {}),
    },
    (reason) => {
      // 连接撤销或同号替换也是原登记的终态，旧 RPC abort 产生的异常不能覆盖它。
      // 外层取消（包括 Hook 已赢）不反抢；兼容立即响应 abort 的传输层原错。
      const cancelledByCaller = lifetime?.aborted;
      if (!cancelledByCaller) finish(() => result.reject(revokedError(reason)));
      grant?.abort();
      rpc.abort();
      if (cancelledByCaller) queueMicrotask(() => result.reject(legacyFailure ?? revokedError(reason)));
    },
  );

  const failLegacy = (error: unknown) => {
    legacyFailure = error;
    const expired = error instanceof ProtocolRequestError &&
      error.code === PROTOCOL_CLIENT_REQUEST_ERROR_CODES.timedOut;
    unregister({ status: expired ? "expired" : "cancelled", deliver: () => finish(() => result.reject(error)) });
  };
  const start = () => {
    // 恢复完成或发布期间，通知回调也能同步替换实例。不能向新实例发旧 RPC。
    if (rpc.signal.aborted) return;
    if (binding.isCurrent?.() === false) return failLegacy(revokedError("cancelled"));
    onRegistered?.();
    if (rpc.signal.aborted) return;
    if (binding.isCurrent?.() === false) return failLegacy(revokedError("cancelled"));
    void startRequest(rpc.signal).then(
      (value) => unregister({ status: "resolved", deliver: () => finish(() => result.resolve({ value })) }),
      failLegacy,
    ).catch(result.reject);
  };
  try {
    // 不直接 await 恢复读取：断线后等待者立即退出，底层读取由 registry 独立排空。
    if (unregister.ready) void unregister.ready.then(start).catch(failLegacy);
    else {
      try {
        start();
      } catch (error) {
        failLegacy(error);
      }
    }
    const winner = await result.promise;
    return "answer" in winner ? mapAnswer(winner.answer) : winner.value;
  } finally {
    unregister();
    rpc.abort();
  }
}
