// Session 常驻池的真实事实适配与去激活执行面。

import type { SessionId } from "@zcode/contracts";
import { zcodeProtocolMethods } from "@zcode/shared";
import { waitForSessionResidencyFinalization } from "../session-execution/index.js";
import type {
  SessionDeactivationDecision,
  SessionResidentPoolHost,
} from "./session-resident-pool.js";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "./server-types.js";
import { SessionLifecycleController } from "../session-lifecycle/index.js";
import { activateSessionRuntime, validateSessionActivationWorkspace } from "./server-operations.js";
import { abortMcpUiToolCallsForSession, clearMcpUiAppToolsForSession } from "./mcp-ui/index.js";

interface SessionResidencyObservation {
  readonly listeners: Set<() => void>;
  readonly runtime: object;
  revision: number;
  removeRuntimeListener: () => void;
}

// 同一个 record 可能同时被常驻池和插件重载观察。WeakMap + 单一 runtime 订阅避免
// 每次创建 host 都叠加监听器；record 释放时显式移除，避免旧 runtime 把 bootstrap 闭包留在内存里。
const residencyObservations = new WeakMap<
  ZCodeProtocolSessionRecord,
  SessionResidencyObservation
>();

function getSessionResidencyObservation(
  record: ZCodeProtocolSessionRecord,
): SessionResidencyObservation {
  const runtime = record.app.runtime;
  const previous = residencyObservations.get(record);
  if (previous && previous.runtime === runtime) return previous;
  // 同 record 更换 runtime 时不能从零开始复用旧窗口；已有的插件订阅仍属于该 record。
  const observation: SessionResidencyObservation = {
    listeners: previous?.listeners ?? new Set(),
    runtime,
    revision: previous ? previous.revision + 1 : 0,
    removeRuntimeListener: () => {},
  };
  const notify = () => {
    if (residencyObservations.get(record) !== observation) return;
    observation.revision += 1;
    for (const listener of [...observation.listeners]) listener();
  };
  // 先占位，防止订阅同步回调重入再注册；若注册过程中已释放，立即注销迟到的句柄。
  residencyObservations.set(record, observation);
  try {
    previous?.removeRuntimeListener();
    const remove = runtime?.onResidencyWorkChanged?.(notify);
    if (remove) {
      if (residencyObservations.get(record) === observation) observation.removeRuntimeListener = remove;
      else remove();
    }
  } catch (error) {
    if (residencyObservations.get(record) === observation) residencyObservations.delete(record);
    throw error;
  }
  return observation;
}

function subscribeSessionResidencyWork(
  record: ZCodeProtocolSessionRecord,
  listener: () => void,
): () => void {
  const { listeners } = getSessionResidencyObservation(record);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function disposeSessionResidencyObservation(record: ZCodeProtocolSessionRecord): void {
  const observation = residencyObservations.get(record);
  if (!observation) return;
  residencyObservations.delete(record);
  observation.listeners.clear();
  observation.removeRuntimeListener();
}

export function getSessionLifecycle(
  context: ZCodeProtocolAgentServerContext,
): SessionLifecycleController {
  return (context.sessionLifecycle ??= new SessionLifecycleController({
    exists: async (sessionId) => {
      const persisted = await context.deps.sessionStore?.getSession(sessionId as SessionId);
      if (persisted?.time.deleted !== undefined) return false;
      return Boolean(persisted || context.sessions.has(sessionId));
    },
    hasRuntime: (sessionId) => context.sessions.has(sessionId),
    runtimeToken: (id) => context.sessions.get(id),
    validateActivation: (sessionId, workspace) =>
      validateSessionActivationWorkspace(context, sessionId, workspace),
    activate: async (sessionId, workspace) => {
      const persistedMessages = await context.v4Gateway?.prepareSessionHistory(
        sessionId,
        workspace,
      );
      await activateSessionRuntime(
        context,
        { sessionId, workspace },
        {
          reusePersistedMessages: true,
          persistedMessages,
        },
      );
    },
    assertCanStop: (sessionId) => {
      // 主动停止不继承 TTL/LRU 的 busy 保护；回收仍由 resident pool 单独预检。
      void sessionId;
    },
    release: (sessionId, initializationFailed) =>
      releaseSessionRecord(context, sessionId, initializationFailed ? "discard" : "close"),
    onOperationSettled: (id) => context.sessions.get(id)?.pluginReload?.check(),
    onChange: (snapshot) => {
      context.logger?.info("Session runtime lifecycle changed", {
        event: "zcode_protocol.session.lifecycle_changed",
        ...snapshot,
      });
      try {
        context.notify({ method: zcodeProtocolMethods.sessionLifecycleChanged, params: snapshot });
      } catch (error) {
        // 通知连接失败不改变已完成的生命周期事实，客户端重连后通过查询对账。
        context.logger?.warn("Session lifecycle notification failed", {
          sessionId: snapshot.sessionId,
          error,
        });
      }
    },
  }));
}

/** 条件关闭和删除复用资源释放；调用方保留自己的产品预检及软删除顺序。 */
export function closeSessionRuntime(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  deleted = false,
): Promise<void> {
  return getSessionLifecycle(context).dispose(sessionId, () =>
    releaseSessionRecord(context, sessionId, deleted ? "delete" : "close"),
  );
}

export function discardSessionRuntime(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
): Promise<void> {
  return getSessionLifecycle(context).dispose(sessionId, () =>
    releaseSessionRecord(context, sessionId, "discard"),
  );
}

/** 仅作 lifecycle.shutdown 的执行回调；生命周期已封住所有新 flight。 */
export function shutdownSessionRuntime(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
): Promise<void> {
  return releaseSessionRecord(context, sessionId, "shutdown");
}

export {
  acquireSessionResidencyFinalization,
  runWithSessionResidencyFinalization,
  type SessionResidencyFinalizationOwner,
} from "../session-execution/index.js";

/**
 * 只释放 resident runtime，不删除任何持久 session/task 事实。
 *
 * 同步摘除与异步关闭由 session lifecycle owner 组合成一个事务；pool 只决定何时回收。
 * registry 缺席不代表已经释放，只有 owner 确认关闭成功后才能恢复新实例。
 */
export async function deactivateSessionRecord(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
): Promise<void> {
  const record = context.sessions.get(sessionId);
  if (!record) return;
  // CommandInbox pin 的拒绝曾发生在 unsubscribe 之后，异常会留下仍在 registry
  // 但收不到 runtime event 的半清 record。所有可预检拒绝必须早于第一个副作用。
  context.v4Gateway?.assertSessionRuntimeDeactivatable(sessionId);
  // 首次 dispose 会认领已有实例；预检重入换代时不能让它认领并关闭另一条 record。
  if (context.sessions.get(sessionId) !== record) {
    throw new Error("Session registration changed during deactivation preflight");
  }
  await getSessionLifecycle(context).dispose(sessionId, () =>
    releaseSessionRecord(context, sessionId, "deactivate"),
  );
}

async function releaseSessionRecord(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  mode: "close" | "deactivate" | "discard" | "delete" | "shutdown" | "handoff",
): Promise<void> {
  // 交接不能用强制 stop 暂停目标或取消执行，也不能只清 LRU：旧连接的 opening、
  // Inbox 和授权必须真正排空后才能归还预留。delete 自身占用命令 gate，不能反等自己。
  const drainProjection = mode === "close" || mode === "handoff" || mode === "shutdown";
  const record = context.sessions.get(sessionId);
  if (!record) {
    if (drainProjection) {
      await context.v4Gateway?.releaseSessionProjection(sessionId);
      if (context.sessions.has(sessionId)) {
        throw new Error("Session registration changed during projection release");
      }
      await context.v4Gateway?.finishSessionRelease(sessionId);
    } else if (mode !== "discard") context.v4Gateway?.disposeSession(sessionId);
    return;
  }
  const ownsRegistration = () => context.sessions.get(sessionId) === record;
  const errors: Error[] = [];
  const failed = (stage: string, cause: unknown) => {
    const error = new Error(`${stage}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    errors.push(error);
    context.logger?.warn("Session release stage failed", {
      event: "zcode_protocol.session.release_stage_failed",
      sessionId,
      mode,
      stage,
      error: error.message,
      code: cause && typeof cause === "object" && "code" in cause ? cause.code : undefined,
    });
  };
  try {
    record.pluginReload?.dispose();
  } catch (error) {
    failed("plugin_reload_dispose", error);
  }
  try {
    disposeSessionResidencyObservation(record);
  } catch (error) {
    failed("residency_unsubscribe", error);
  }
  let projectionReleased: Promise<void> | undefined;
  if (mode === "close" || mode === "deactivate" || mode === "handoff") {
    // 在任何异步清理前阻止 runtime 新唤醒；deactivate 不暂停目标，只关闭旧实例准入。
    try {
      record.app.runtime?.beginShutdown?.();
    } catch (error) {
      failed("close_admission", error);
    }
  }
  if (mode === "close") {
    try {
      const target = await record.app.readTarget?.();
      if (ownsRegistration() && target?.status === "active") await record.app.updateTargetStatus?.("paused");
    } catch (error) {
      failed("goal_pause", error);
    }
    try {
      record.app.runtime?.stopActiveForegroundExecution?.({ reason: "session runtime restarting" });
      record.activeAbortController?.abort(new Error("Session runtime restarting"));
    } catch (error) {
      failed("cancel_execution", error);
    }
  }
  try {
    record.unsubscribe?.();
  } catch (error) {
    failed("unsubscribe", error);
  }
  // readTarget 的 await 及 unsubscribe / gateway 的同步回调都能重入。按 ID 操作前必须
  // 复核原 record；换代后只能收尾手中的旧句柄，不能碰新投影、订阅或 LRU。
  if (ownsRegistration()) {
    try {
      if (drainProjection)
        projectionReleased = context.v4Gateway
          ?.releaseSessionProjection(sessionId)
          .catch((error: unknown) => {
            failed("projection_release", error);
          });
      else if (mode === "deactivate") context.v4Gateway?.deactivateSession(sessionId);
      else if (mode === "delete") context.v4Gateway?.disposeSession(sessionId, { deleted: true });
    } catch (error) {
      failed("projection_release", error);
    }
  }
  const detached = ownsRegistration();
  if (detached) {
    context.sessions.delete(sessionId);
    context.sessionResidentPool?.forget(sessionId);
    try {
      // 共享 MCP 连接可跨会话、跨卸载存活；实例凭证与反向工具只能归旧 record 所有。
      abortMcpUiToolCallsForSession(sessionId);
      clearMcpUiAppToolsForSession(context, sessionId);
      if (mode !== "shutdown" && record.app.unsubscribeMcpResourcesForUi) {
        await record.app.unsubscribeMcpResourcesForUi(`${sessionId}|`);
      }
    } catch (error) {
      failed("mcp_ui_release", error);
    }
  } else {
    failed("runtime_replaced", new Error("Session registration changed during release"));
  }
  // 一个清理步骤失败不能跳过 app.close；最终错误仍由生命周期 owner 隔离。
  let runtimeClosed = false;
  try {
    await record.app.close?.();
    runtimeClosed = true;
  } catch (error) {
    failed("runtime_close", error);
  }
  // 投影的拒绝必须始终被消费；只有真实 runtime close 完成后才能结算其执行队列。
  await projectionReleased;
  if (runtimeClosed) {
    try {
      await waitForSessionResidencyFinalization(record);
      if (drainProjection && detached && !context.sessions.has(sessionId)) {
        await context.v4Gateway?.finishSessionRelease(sessionId);
      }
    } catch (error) {
      failed("execution_finalization", error);
    }
  }
  try {
    if (mode !== "shutdown") await record.eventStore.deleteSession(sessionId as SessionId);
  } catch (error) {
    // 独立内存投影不拥有运行资源；失败不阻止替代实例，保留诊断即可。
    context.logger?.warn("Session event cache cleanup failed", {
      event: "zcode_protocol.session.event_cache_cleanup_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      `Session runtime release failed: ${errors.map((error) => error.message).join("; ")}`,
    );
  await record.releaseRuntimeReservation?.();
}

// 发布排空、队列和 Inbox pin 由 gateway 汇总。只有明确返回 false 才能放行，
// 否则旧的 `!undefined` 会让交接、自动重载与常驻池对同一会话得出相反结论。
function readProtocolWork(context: ZCodeProtocolAgentServerContext, id: string) {
  return {
    hasPendingInteractions: context.v4Interactions?.hasPendingForSession?.(id) !== false,
    hasQueuedCommands: context.v4Gateway?.hasResidencyBlockingCommands?.(id) !== false,
  };
}

function readExecutionWork(
  context: ZCodeProtocolAgentServerContext,
  id: string,
  record: ZCodeProtocolSessionRecord,
) {
  const lifecycle = context.sessionLifecycle;
  const protocol = readProtocolWork(context, id);
  return {
    ...protocol,
    hasResidencyBlockingWork:
      (lifecycle !== undefined && (!lifecycle.isReady(id) || lifecycle.hasPendingWork(id))) ||
      context.sessionCreationIds?.has(id) === true ||
      record.activeAbortController !== undefined ||
      (record.residencyFinalizationCount ?? 0) !== 0 ||
      record.app.runtime?.hasResidencyBlockingWork?.() !== false ||
      context.sessions.get(id) !== record,
  };
}

function protocolIsIdle(work: ReturnType<typeof readProtocolWork>): boolean {
  return !work.hasPendingInteractions && !work.hasQueuedCommands;
}

/** 未加载返回 null。执行探测不续期、也不为正在停止的 runtime 重新注册监听。 */
export function readSessionBusyState(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
): "busy" | "idle" | null {
  const record = context.sessions.get(sessionId);
  if (!record) return null;
  const work = readExecutionWork(context, sessionId, record);
  return !work.hasResidencyBlockingWork && protocolIsIdle(work) ? "idle" : "busy";
}

/** 观察者不等于工作。反过来，即使 registry 已摘除，释放和冷启动也可能仍在途。 */
export function isWorkspaceExecutionIdle(context: ZCodeProtocolAgentServerContext): boolean {
  if (
    context.sessionResidentPool?.hasPendingOperations() !== false ||
    context.v4Gateway?.hasPendingWorkspaceWork?.() !== false ||
    context.sessionLifecycle?.hasPendingWork() ||
    context.sessionCreationIds?.size ||
    context.sessionRequestCounts?.size
  ) return false;
  for (const id of context.sessions.keys()) {
    if (readSessionBusyState(context, id) !== "idle") return false;
  }
  return true;
}

/** 只由 session/releaseIdle 调用。server 已封住同 ID 的后续请求，自己只占一个请求计数。 */
export async function releaseIdleSession(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  const pool = context.sessionResidentPool;
  const gateway = context.v4Gateway;
  if (!pool || !gateway || !sessionId.trim()) return false;
  const lifecycle = getSessionLifecycle(context);
  const record = context.sessions.get(sessionId);
  const eligible = () =>
    isCurrent() &&
    context.sessions.get(sessionId) === record &&
    context.sessionRequestCounts?.get(sessionId) === 1 &&
    pool.operationCount(sessionId) === 0 &&
    !context.sessionCreationIds?.has(sessionId) &&
    !lifecycle.hasPendingWork(sessionId) &&
    (record
      ? record.persistence === "immediate" && readSessionBusyState(context, sessionId) === "idle"
      : protocolIsIdle(readProtocolWork(context, sessionId)));
  if (!eligible()) return false;

  // 进程租约只防 sampler，不 touch 目标。存储屏障期间仍可断线、换代或产生后台工作。
  const release = await pool.acquireOperation([]);
  try {
    const store = context.deps.sessionStore;
    await store?.assertSessionNotDeleting?.(sessionId as SessionId);
    if (!record && !lifecycle.hasReleasedRuntime(sessionId)) {
      // history-only 没有 record；必须有可信持久事实，不能把任意陌生 ID 当成已释放。
      const stored = await store?.getSession(sessionId as SessionId);
      if (!stored || stored.id !== sessionId || stored.time.deleted !== undefined) return false;
    }
    // 最终预检和 lifecycle 占位属于同一同步片。即使只有旧投影也通过同一个 owner 排空。
    if (!eligible()) return false;
    await lifecycle.dispose(sessionId, () => releaseSessionRecord(context, sessionId, "handoff"));
    return isCurrent() && !context.sessions.has(sessionId) && !lifecycle.hasPendingWork(sessionId) &&
      protocolIsIdle(readProtocolWork(context, sessionId));
  } finally {
    release();
  }
}

export function createSessionResidentPoolHost(
  context: ZCodeProtocolAgentServerContext,
): SessionResidentPoolHost {
  return {
    deactivate: (sessionId) => deactivateSessionRecord(context, sessionId),
    onOperationsReleased: (id) => context.sessions.get(id)?.pluginReload?.check(),
    listSessionIds: () => [...context.sessions.keys()],
    runtimeToken: (id) => context.sessions.get(id),
    readResidencyFacts: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      // 显式 stop 在 readTarget 等待期间仍然在册，但 listener 已拆；不能被采样重新挂回。
      const observation = context.sessionLifecycle?.isStopping(sessionId)
        ? undefined
        : getSessionResidencyObservation(record);
      return {
        runtimeToken: record,
        residencyRevision: observation?.revision ?? 0,
        hasLegacySubscriber: record.legacyStreamSubscribed === true,
        hasSubscribers: context.v4Gateway?.hasConversationSubscribers?.(sessionId) !== false,
        lastActivityAt: record.updatedAt,
        persisted: record.persistence === "immediate",
        ...readExecutionWork(context, sessionId, record),
      };
    },
    onDeactivated: (sessionId, decision) => {
      context.logger?.info("Session resident runtime deactivated", {
        ...deactivationLogContext(decision),
        event: "zcode_protocol.session.resident_deactivated",
        sessionId,
      });
    },
    onError: (sessionId, error, decision) => {
      context.logger?.warn("Session resident deactivation failed", {
        ...deactivationLogContext(decision),
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.session.resident_deactivation_failed",
        sessionId,
      });
    },
  };
}

function deactivationLogContext(
  decision: SessionDeactivationDecision,
): Record<string, number | string> {
  return {
    highWaterCount: decision.highWaterCount,
    idleMs: decision.idleMs,
    idleTimeoutMs: decision.idleTimeoutMs,
    reason: decision.reason,
    residentCountBefore: decision.residentCountBefore,
    targetCount: decision.targetCount,
  };
}

/** 只登记本实例的意图，绝不能在安装工具内部 await 自己这一轮的结束。 */
export function requestPluginSessionReload(
  context: ZCodeProtocolAgentServerContext,
  record: ZCodeProtocolSessionRecord,
): void {
  const id = record.app.sessionId;
  if (context.sessions.get(id) !== record || record.pluginReload) return;
  const lifecycle = getSessionLifecycle(context);
  if (lifecycle.isStopping(id)) return;
  let disposed = false;
  let checking = false;
  let revision = 0;
  let waitingForFinalization = false;
  const removeWorkListener = subscribeSessionResidencyWork(record, check);
  function dispose() {
    if (disposed) return;
    disposed = true;
    delete record.pluginReload;
    removeWorkListener();
  }
  function idle() {
    return (
      !disposed &&
      context.sessions.get(id) === record &&
      record.persistence === "immediate" &&
      readSessionBusyState(context, id) === "idle" &&
      !context.sessionResidentPool?.operationCount(id)
    );
  }
  function check() {
    revision++;
    if (checking || disposed) return;
    checking = true;
    queueMicrotask(() => {
      void evaluate()
        .catch((error) => {
          // 读取安全事实失败时不冒险中断任务；后续显式重启仍由同一个生命周期处理。
          dispose();
          context.logger?.warn("Plugin session reload failed", { sessionId: id, error });
        })
        .finally(() => {
          checking = false;
          if (!disposed && evaluated !== revision) check();
        });
    });
  }
  let evaluated = 0;
  async function evaluate() {
    evaluated = revision;
    if (disposed) return;
    if (record.residencyFinalizationCount && !waitingForFinalization) {
      waitingForFinalization = true;
      void waitForSessionResidencyFinalization(record).then(() => {
        waitingForFinalization = false;
        check();
      });
    }
    if (!idle()) return;
    const [goal, admitted] = await Promise.all([
      record.app.readTarget(),
      context.deps.sessionStore?.listSessionInputs?.({
        sessionID: id as SessionId,
        status: "admitted",
      }),
    ]);
    // DB 读取期间可以有新输入。丢弃过期读结果，并在同一同步片检查租约、取得 restart flight。
    if (evaluated !== revision || goal?.status === "active" || admitted?.length || !idle()) return;
    const flight = lifecycle.restartIdle(id);
    if (flight) {
      dispose();
      await flight;
    }
  }
  record.pluginReload = { check, dispose };
  check();
}
