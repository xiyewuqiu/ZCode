// PermissionRequest hook 链与交互 broker 的并发竞速。
//
// 旧路径在 emitPermissionRequested 之后串行 await hook
// 链，broker 的应答 deferred 要等 hook 返回才注册。同步 hook（把权限请求转投外部 UI 并
// 阻塞等待外部点击的桥接程序）挂起期间，确认窗已对用户可见，但所有点击都被
// resolveInteraction 按「未命中即幂等成功」丢弃——确认窗永久死亡，turn 永久挂起。
// 修法：两个应答方并发启动、先到的决定生效、败者立即 abort 且不被等待。
import type { PermissionBrokerResult } from "@zcode/contracts";

export interface PermissionResponderRaceInput {
  /**
   * hook 链应答方。resolve `undefined` 表示无决定（退赛，只剩 broker 单边等待）；
   * 抛错同样按退赛处理并回调 {@link PermissionResponderRaceInput.onHookFailure}——
   * 辅助应答方的基础设施故障不应替用户做拒绝决定。
   */
  runHooks: (signal: AbortSignal) => Promise<PermissionBrokerResult | undefined>;
  /**
   * broker 应答方。应答通道（v4 interaction deferred / TUI 审批队列）必须在本函数
   * 调用内同步占位，异步恢复完成后由 registered 开放确认窗。登记裁决或提交授权前
   * 可用 claimResponse 同步排除 Hook，同一请求只能取得一次，提交重试复用首次结果。
   * 拒绝（超时、取消、fail-closed）在 hook 未胜出时原样上抛。
   */
  requestBroker: (
    signal: AbortSignal,
    claimResponse: () => boolean,
  ) => Promise<PermissionBrokerResult>;
  /** 外层 turn 取消信号：立即禁止抢答，abort 双方，不等待响应。 */
  signal?: AbortSignal;
  /** hook 链抛错且竞速尚未收口时回调（调用方记 warn 日志）。 */
  onHookFailure?: (error: unknown) => void;
}

export interface PermissionResponderRaceOutcome {
  result: PermissionBrokerResult;
  source: "hook" | "broker";
}

export async function racePermissionResponders(
  input: PermissionResponderRaceInput,
): Promise<PermissionResponderRaceOutcome> {
  const { signal } = input;
  signal?.throwIfAborted();
  const hookController = new AbortController();
  const brokerController = new AbortController();
  const outcome = Promise.withResolvers<PermissionResponderRaceOutcome>();
  let settled = false;
  let brokerClaimed = false;

  const settle = (complete: () => void, loser: AbortController) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", onAbort);
    complete();
    loser.abort();
  };
  const fail = (error: unknown) => settle(() => outcome.reject(error), hookController);
  function onAbort() {
    // 只转发 abort 会让不响应取消的双方永久挂起。信号一旦撤销立即禁止抢答；
    // 保留同步响应 abort 的 broker 原错，否则在本轮微任务中以外层原因收口。
    hookController.abort(signal?.reason);
    brokerController.abort(signal?.reason);
    queueMicrotask(() => fail(signal?.reason));
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  const claimResponse = () => {
    if (settled || brokerClaimed || signal?.aborted) return false;
    brokerClaimed = true;
    hookController.abort();
    // Hook 的取消处理可同步触发 turn 取消，返回前须再次确认。
    return !signal?.aborted;
  };
  try {
    // 必须同步调用，不能用 Promise.then 推迟 broker 登记。
    void input.requestBroker(brokerController.signal, claimResponse).then((result) => {
      if (!signal?.aborted) settle(() => outcome.resolve({ result, source: "broker" }), hookController);
    }, fail);
  } catch (error) {
    fail(error);
  }

  const hookMayRespond = () => !settled && !brokerClaimed && !signal?.aborted;
  const forfeit = (error: unknown) => {
    if (hookMayRespond()) input.onHookFailure?.(error);
  };
  if (hookMayRespond()) {
    try {
      void input.runHooks(hookController.signal).then((decision) => {
        if (decision === undefined || !hookMayRespond()) return;
        settle(() => outcome.resolve({ result: decision, source: "hook" }), brokerController);
      }, forfeit);
    } catch (error) {
      forfeit(error);
    }
  }
  return outcome.promise;
}
