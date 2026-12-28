// Session 常驻池的真实事实适配与去激活执行面。

import type { SessionId } from "@zcode/contracts";
import { zcodeProtocolMethods } from "@zcode/shared";
import {
  captureSessionExecutionTarget,
  waitForSessionResidencyFinalization,
} from "../session-execution/index.js";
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

/** 每个协议上下文复用一套生命周期控制器，串行处理同会话的启动、停止和释放。 */
export function getSessionLifecycle(
  context: ZCodeProtocolAgentServerContext,
): SessionLifecycleController {
  return (context.sessionLifecycle ??= new SessionLifecycleController({
    exists: async (sessionId) => {
      // 修复原因（2026-12-28）：局部替身会话存储可能只实现本轮需要的接口；缺 getSession
      // 时按内存登记判断，不能把测试存储的缺省方法变成未处理异常。
      const store = context.deps.sessionStore;
      const persisted = typeof store?.getSession === "function"
        ? await store.getSession(sessionId as SessionId) : undefined;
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

/** 丢弃未成功初始化的实例，复用生命周期控制器收尾，不表示删除了持久会话。 */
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
 * 只释放驻留运行态，不删除持久事实。登记表缺项不能证明异步关闭已结束。
 * 批量释放传入 stillEligible 时，预检撤退必须报错，不能误报目录已可删除。
 */
export async function deactivateSessionRecord(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  stillEligible?: () => boolean,
): Promise<void> {
  const closing = startDeactivation(context, sessionId, stillEligible);
  if (!closing && stillEligible) throw new Error("Session changed during directory release");
  await closing;
}

function startDeactivation(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  stillEligible?: () => boolean,
): Promise<void> | undefined {
  const record = context.sessions.get(sessionId);
  if (!record) return;
  // 修复原因：退订后才发现 CommandInbox 仍占用会留下收不到事件的半关闭记录。先预检再拆监听。
  context.v4Gateway?.assertSessionRuntimeDeactivatable(sessionId);
  // 预检可以同步重入。最后一次复核与占位之间不能 await 或通知外部观察者。
  if (stillEligible && !stillEligible()) return;
  if (context.sessions.get(sessionId) !== record) {
    throw new Error("Session registration changed during deactivation preflight");
  }
  return getSessionLifecycle(context).dispose(sessionId, () =>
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
  const { app, releaseRuntimeReservation } = record;
  const runtime = app.runtime;
  const ownsRegistration = () => context.sessions.get(sessionId) === record &&
    record.app === app && app.runtime === runtime;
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
      runtime?.beginShutdown?.();
    } catch (error) {
      failed("close_admission", error);
    }
  }
  if (mode === "close") {
    try {
      const target = await app.readTarget?.();
      if (ownsRegistration() && target?.status === "active") await app.updateTargetStatus?.("paused");
    } catch (error) {
      failed("goal_pause", error);
    }
    try {
      runtime?.stopActiveForegroundExecution?.({ reason: "session runtime restarting" });
      if (ownsRegistration()) record.activeAbortController?.abort(new Error("Session runtime restarting"));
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
      if (mode !== "shutdown" && app.unsubscribeMcpResourcesForUi) {
        await app.unsubscribeMcpResourcesForUi(`${sessionId}|`);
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
    if (app.runtime !== runtime) throw new Error("Session runtime changed before close");
    await app.close?.();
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
  // close、投影与内存事件清理都跨越 await。不能临时重读同名实例的预留，或在新收尾
  // 已经进场时把旧释放签成成功；无法确认的句柄交给 lifecycle 隔离，不盲目重试。
  if (context.sessions.has(sessionId) || record.releaseRuntimeReservation !== releaseRuntimeReservation ||
      (record.residencyFinalizationCount ?? 0) !== 0 ||
      (mode === "handoff" && !protocolIsIdle(readProtocolWork(context, sessionId)))) {
    throw new Error("Session ownership changed during release");
  }
  await releaseRuntimeReservation?.();
}

// 修复原因：把未知队列状态当作空闲会让交接、重载和容量回收得出相反结论；只接受明确的空闲事实。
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
  const runtime = record.app.runtime;
  const protocol = readProtocolWork(context, id);
  // 不从订阅数或 UI 的 ready 倒推空闲。Core 聚合还包含 sidecar；旧适配器单独暴露的
  // 执行轮、准入队列、子任务或 broker 审批也能否决，不能用聚合 false 覆盖它们。
  const retiring = lifecycle !== undefined && (!lifecycle.isReady(id) || lifecycle.hasPendingWork(id));
  const runtimeBusy = retiring || runtime?.hasResidencyBlockingWork?.() !== false ||
    runtime.getActiveForegroundExecutionId?.() !== undefined || runtime.getActiveTurnInfo?.() !== undefined ||
    runtime.hasActiveOrQueuedTurnWork?.() === true || runtime.hasRunningBackgroundTasks?.() === true;
  return {
    hasPendingInteractions: protocol.hasPendingInteractions ||
      (!runtimeBusy && (runtime.getPendingPermissionRequests?.()?.length ?? 0) > 0),
    hasQueuedCommands: protocol.hasQueuedCommands,
    hasResidencyBlockingWork:
      runtimeBusy || context.sessionCreationIds?.has(id) === true ||
      record.activeAbortController !== undefined || (record.residencyFinalizationCount ?? 0) !== 0 ||
      record.app.runtime !== runtime || context.sessions.get(id) !== record,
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
  const pending = () => context.sessionResidentPool?.hasPendingOperations() !== false ||
    context.sessionLifecycle?.hasPendingWork() === true ||
    Boolean(context.sessionCreationIds?.size || context.sessionRequestCounts?.size);
  if (pending()) return false;
  // 用原批次复核，避免遍历 live Map 时漏掉换代，或在事实读取重入后沿用旧的零租约。
  const residents = [...context.sessions];
  for (const [id] of residents) {
    if (readSessionBusyState(context, id) !== "idle") return false;
  }
  return context.v4Gateway?.hasPendingWorkspaceWork?.() === false && !pending() &&
    context.sessions.size === residents.length &&
    residents.every(([id, record]) => context.sessions.get(id) === record);
}

/** 只交接原请求独占且已空闲的持久会话；等待后复核原实例和预留，不以强制停止替代交接。 */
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
  const reservation = record?.releaseRuntimeReservation;
  const store = context.deps.sessionStore;
  const ownsRequest = () => isCurrent() && context.sessionResidentPool === pool &&
    context.v4Gateway === gateway && context.sessionLifecycle === lifecycle && context.deps.sessionStore === store &&
    context.sessionRequestCounts?.get(sessionId) === 1 && !pool.hasPendingOperations(sessionId) &&
    !context.sessionCreationIds?.has(sessionId) && !lifecycle.hasPendingWork(sessionId);
  const registered = () => context.sessions.get(sessionId) === record &&
    record?.releaseRuntimeReservation === reservation;
  const eligible = () => registered() && ownsRequest() && (record
    ? record.persistence === "immediate" && readSessionBusyState(context, sessionId) === "idle"
    : protocolIsIdle(readProtocolWork(context, sessionId)));
  if (!eligible()) return false;
  // 同一 record 也可能换绑 runtime 或完整跑过新一轮；仅比较 ID 和瞬时 busy 会误关后继。
  const execution = record && captureSessionExecutionTarget(record, registered);
  const observation = record && residencyObservations.get(record);
  const revision = observation?.revision;
  const capturedRuntimeIsCurrent = () => !record || (
    execution?.isCurrent() === true &&
    residencyObservations.get(record) === observation &&
    observation?.revision === revision
  );
  const release = await pool.acquireOperation([], { rebalanceOnRelease: false });
  try {
    if (!registered() || !ownsRequest()) return false;
    await store?.assertSessionNotDeleting?.(sessionId as SessionId);
    if (!capturedRuntimeIsCurrent() || !eligible()) return false;
    if (!record && !lifecycle.hasReleasedRuntime(sessionId)) {
      // history-only 没有 record；必须有可信持久事实，不能把任意陌生 ID 当成已释放。
      const stored = await store?.getSession(sessionId as SessionId);
      if (!stored || stored.id !== sessionId || stored.time.deleted !== undefined) return false;
    }
    // 最终预检和 lifecycle 占位属于同一同步片。即使只有旧投影也通过同一个 owner 排空。
    if (!capturedRuntimeIsCurrent() || !eligible()) return false;
    await lifecycle.dispose(sessionId, () => releaseSessionRecord(context, sessionId, "handoff"));
    return isCurrent() && !context.sessions.has(sessionId) && !lifecycle.hasPendingWork(sessionId) &&
      protocolIsIdle(readProtocolWork(context, sessionId));
  } finally {
    release();
  }
}

/** 将当前上下文的会话记录、生命周期和运行工作映射为驻留池可读取的事实。 */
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
