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
  fullAccess?: (mode: "guarded" | "yolo", signal: AbortSignal) => Promise<void>;
};

function revokedError(reason: "cancelled" | "expired") {
  return reason === "expired"
    ? new ProtocolRequestError(PROTOCOL_CLIENT_REQUEST_ERROR_CODES.timedOut, "Client request timed out")
    : new ProtocolRequestError(PROTOCOL_CLIENT_REQUEST_ERROR_CODES.cancelled, "Client request aborted");
}

/** 两条应答都由原登记裁决；不能靠反向 RPC 响应 abort 才兑现 V4 或撤销结果。 */
export async function raceClientRequestWithV4Interaction<T>(
  context: ZCodeProtocolAgentServerContext,
  interactionId: string,
  outerSignal: AbortSignal | undefined,
  startRequest: (signal: AbortSignal) => Promise<T>,
  mapAnswer: (answer: V4InteractionAnswer) => T,
  registrationOptions: RaceRegistration,
  onRegistered?: () => void,
): Promise<T> {
  const { fullAccess, signal, ...binding } = registrationOptions;
  const lifetime = signal && outerSignal ? AbortSignal.any([signal, outerSignal]) : signal ?? outerSignal;
  if (lifetime?.aborted) throw revokedError("cancelled");

  const rpc = new AbortController();
  // 正常 V4 胜出只需终止 RPC；撤销、过期或换代才中止授权，不能反向取消工具。
  const grant = fullAccess && new AbortController();
  const result = Promise.withResolvers<{ answer: V4InteractionAnswer } | { value: T }>();
  let legacyFailure: unknown;
  const unregister = context.v4Interactions.register(
    interactionId,
    (answer) => {
      result.resolve({ answer });
      rpc.abort();
    },
    {
      ...binding,
      signal: lifetime,
      ...(fullAccess && grant ? { fullAccess: (mode) => fullAccess(mode, grant.signal) } : {}),
    },
    (reason) => {
      grant?.abort();
      rpc.abort();
      // 已失败的 RPC（包括同步响应 abort 的传输层）保留原错误；不等忽略取消的对端。
      queueMicrotask(() => result.reject(
        reason === "cancelled" && legacyFailure !== undefined ? legacyFailure : revokedError(reason),
      ));
    },
  );

  const failLegacy = (error: unknown) => {
    legacyFailure = error;
    const expired = error instanceof ProtocolRequestError &&
      error.code === PROTOCOL_CLIENT_REQUEST_ERROR_CODES.timedOut;
    unregister({ status: expired ? "expired" : "cancelled", deliver: () => result.reject(error) });
  };
  try {
    // 注册期间的同步回调也可以撤销本代，不能再向下一代 sink 发送旧请求。
    if (!rpc.signal.aborted) onRegistered?.();
    if (!rpc.signal.aborted) {
      try {
        void startRequest(rpc.signal).then(
          (value) => unregister({ status: "resolved", deliver: () => result.resolve({ value }) }),
          failLegacy,
        ).catch(result.reject);
      } catch (error) {
        // 没有客户端时 requestClient 会同步抛错，和异步拒绝沿用同一收口路径。
        failLegacy(error);
      }
    }
    const winner = await result.promise;
    return "answer" in winner ? mapAnswer(winner.answer) : winner.value;
  } finally {
    unregister();
  }
}
