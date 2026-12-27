import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { IZCodeAgentService } from "@zcode/services";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import { SESSION_RESIDENT_ERROR_CODES } from "@zcode/shared/session-resident";
import type { SessionResidentNoticeState } from "@/session-resident/contract.js";
import { logger } from "@/logger.js";
import type { ConversationStoreState } from "@/v4/conversationProjectionStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useServices } from "@/hooks/useServices.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

export function useZCodeAgentService(
  workspacePath?: string,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string | null,
): IZCodeAgentService {
  // 有无工作区可随路由变化，不能条件调用不同的 Hook。
  const context = useServices();
  const scoped = useWorkspaceServices(workspacePath, preferredRemoteSessionId, workspaceIdentity);
  return (workspacePath ? scoped : context).zcodeAgentService;
}

export type SessionAccessNoticeState = SessionResidentNoticeState;

type SessionAccessState = "owner" | SessionAccessNoticeState;

interface AccessView {
  binding: object;
  state: SessionAccessState;
  ownerBusy: boolean;
  canWrite: () => boolean;
  refresh: () => Promise<void>;
  takeover?: () => Promise<void>;
}

const allowWrite = () => true;
const blockWrite = () => false;

/** 只投影本地 Host 的写租约；不参与首次 acquire，也不把连接就绪当作写授权。 */
export function useDesktopSessionAccess({
  isDesktop,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  sessionId,
  focused,
  lease,
  projection,
  isConnectionCurrent,
}: {
  isConnectionCurrent?: () => boolean;
  isDesktop: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  sessionId: string | null;
  focused: boolean;
  lease: SessionLease | null;
  projection: ConversationStoreState;
}) {
  // Pane 已注入精确的连接；按路径二次解析会误借同路径的活动远端。
  const service = useServices().zcodeAgentService;
  const identity = workspaceIdentity?.trim();
  const enabled =
    isDesktop && !!sessionId && !remoteSessionId?.trim() && !isRemoteWorkspaceIdentity(identity ?? "");
  const store = lease && lease.sessionId === sessionId ? lease.store : null;
  const subscriptionId =
    projection.status === "live" &&
    projection.projectionReady === true &&
    projection.snapshot?.sessionId === sessionId
      ? projection.subscriptionId
      : null;
  const generation = store?.subscriptionGeneration;
  const logEpoch = sessionId ? projection.snapshot?.logEpoch : undefined;
  const binding = useMemo(() => {
    if (!sessionId || !store || !subscriptionId) return null;
    // Desktop 与 Web 都会在 ACK 和新首帧之间保留旧快照。回调执行时重读 store，
    // 不能等 React 提交下一帧才封写，也不能用旧回调写入换代后的同名会话。
    const sameSubscription = () => {
      const live = store.getState();
      return (
        isConnectionCurrent?.() !== false &&
        store.subscriptionGeneration === generation &&
        live.status === "live" &&
        live.projectionReady === true &&
        live.subscriptionId === subscriptionId &&
        live.snapshot?.sessionId === sessionId &&
        live.snapshot.logEpoch === logEpoch &&
        live.lifecycle?.state !== "stopping" &&
        live.lifecycle?.state !== "faulted"
      );
    };
    return {
      service, store, sameSubscription,
      target: { workspacePath, ...(identity ? { workspaceIdentity: identity } : {}), sessionId },
    };
  }, [generation, identity, isConnectionCurrent, logEpoch, service, sessionId, store, subscriptionId, workspacePath]);
  const [view, setView] = useState<AccessView | null>(null);

  useLayoutEffect(() => {
    if (!enabled || !binding) {
      setView(null);
      return;
    }
    const { service, store, sameSubscription, target } = binding;
    let active = true;
    let request = 0;
    let state: SessionAccessState = "checking";
    let ownerBusy = false;
    const current = () => active && sameSubscription();
    const canWrite = () => state === "owner" && current();
    const publish = (next: SessionAccessState, nextOwnerBusy = false) => {
      // 修复原因（2026-12-27）：忙拒绝只是上一次接管的结果；若只比较 state，后续
      // getSessionAccess 仍为 readonly 时会永久保留过期 ownerBusy 文案。
      if (state === next && ownerBusy === nextOwnerBusy) return;
      state = next;
      ownerBusy = nextOwnerBusy;
      setView({
        binding,
        state,
        ownerBusy,
        canWrite,
        refresh,
        takeover: service.takeoverSessionOwnership ? takeover : undefined,
      });
    };
    const refresh = async () => {
      if (!current() || state === "taking-over" || state === "reconnecting" ||
          state === "unavailable" || state === "disconnected") return;
      const id = ++request;
      try {
        const role = await service.getSessionAccess?.(target);
        if (!current() || id !== request) return;
        // 另一视图刚接管时，聚焦查询可能早于重订阅。旧只读流不能仅凭查询结果解锁。
        if (role === "owner" && state !== "checking" && state !== "owner") {
          publish("unavailable");
          return;
        }
        // 修复原因（2026-12-27）：failed 只保留上次接管结果，不代表本轮仍忙。
        // 重新取证仍为 readonly 时保留重试入口，但清掉过期 ownerBusy 投影。
        if (role === "readonly" && state === "failed") {
          publish("failed", false);
          return;
        }
        publish(role === "owner" || role === "readonly" ? role : "unavailable");
      } catch {
        if (!current() || id !== request) return;
        logger.warn("[session-access] 无法确认本地会话权限，保持只读");
        publish("unavailable");
      }
    };
    const takeover = async () => {
      if (!current() || !service.takeoverSessionOwnership ||
          (state !== "readonly" && state !== "failed")) return;
      // 先封住连点和在途查询。拒绝时不碰原订阅，继续接收旧 owner 的尾帧。
      ++request;
      publish("taking-over");
      try {
        await service.takeoverSessionOwnership(target);
      } catch (error) {
        if (!current()) return;
        // 修复原因（2026-12-27）：只有明确拒绝才可沿用原只读订阅。回执丢失时，
        // 归属可能已经变更；不重发接管，交给用户重连后按新订阅确认权限。
        const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
        const ownerBusy = code === SESSION_RESIDENT_ERROR_CODES.ownerBusy;
        const refused = ownerBusy || code === SESSION_RESIDENT_ERROR_CODES.takeoverRejected;
        logger.warn("[session-access] 接管未成功", { refused, ownerBusy });
        publish(refused ? "failed" : "unavailable", ownerBusy);
        // 活窗拒绝和旧端口已无只读授权可能使用同一拒绝码，复核原连接，不据此升权。
        if (refused) void refresh();
        return;
      }
      // 只读订阅不能原地升权。即使发起 pane 已切走，共享或 keep-warm 的原 store 仍会
      // 被复用；只重绑原来的那一代，绝不向新 pane 发布旧回执，也不重连已换代的订阅。
      if (!sameSubscription()) return;
      if (active) publish("reconnecting");
      // retry() 会附带旧初始化请求。接管只取新首帧，正常订阅错误由 store.status 驱动重连入口。
      try {
        await store.connect({ forceSnapshot: true, resetLifecycle: true });
      } catch (error) {
        // 仅原代尚未撤销时收口；新代的状态由新的 binding 管理。
        if (current()) publish("disconnected");
        logger.warn("[session-access] 接管后重新挂接失败", error);
      }
    };
    void refresh();
    return () => { active = false; };
  }, [binding, enabled]);

  const currentView = enabled && view?.binding === binding ? view : null;
  const refresh = currentView?.refresh;
  const wasFocused = useRef(focused);
  useEffect(() => {
    const gainedFocus = focused && !wasFocused.current;
    wasFocused.current = focused;
    if (!focused || !refresh) return;
    if (gainedFocus) void refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [focused, refresh]);

  // 旧投影不是权限查询失败。断线保留可读记录和手动重挂入口，不能自动重放写请求。
  const retained = sessionId !== null && projection.snapshot?.sessionId === sessionId;
  const state: SessionAccessState = currentView?.state ?? (
    projection.status === "error" || (retained && projection.status === "closed") ? "disconnected" :
    !binding && retained ? "reconnecting" : "checking"
  );
  // 非本机端不申请本机租约，但正式会话仍须在原订阅上写。草稿预热先于首次订阅。
  const requiresNotice = enabled || (retained && !binding);
  return {
    notice: requiresNotice && state !== "owner" ? state : null,
    ownerBusy: currentView?.ownerBusy ?? false,
    canWrite: enabled
      ? currentView?.canWrite ?? blockWrite
      : sessionId === null ? allowWrite : binding?.sameSubscription ?? blockWrite,
    refresh,
    takeover: currentView?.takeover,
  };
}
