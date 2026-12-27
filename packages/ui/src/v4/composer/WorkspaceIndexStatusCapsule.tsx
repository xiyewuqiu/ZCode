/** 输入框只读索引胶囊：只向所属 Host 批读状态，点击仅打开唯一的索引管理页。 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { DatabaseIcon, RefreshCwIcon } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { isProxyMethodNotFoundError } from "@zcode/rpc";
import { isContextVectorIndexing, resolveContextIndexState, type ContextStatusSnapshot } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  matchIndexSnapshot,
  resolveIndexTarget,
  sameIndexRoute,
  type IndexWorkspaceTarget,
} from "@/context-engine-settings/contract.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { logger } from "@/logger.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useRemoteConversationAvailable } from "@/v4/RemoteConversationAvailability.js";

const INDEX_STATUS_POLL_INTERVAL_MS = 12_000;
const READ_LABELS = {
  offline: "remote.status.offline",
  unsupported: "settings.contextEngine.index.readUnsupported",
  loading: "common.loading",
  failed: "status.index.unavailable",
} as const;

const STATE_LABELS = {
  building: "status.index.indexing",
  paused: "settings.contextEngine.index.state.paused",
  error: "settings.contextEngine.index.state.error",
} as const;

interface WorkspaceIndexStatusCapsuleProps {
  workspacePath: string;
  worktreeCwd?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

function useWorkspaceIndexStatus({
  workspacePath,
  worktreeCwd,
  workspaceIdentity,
  remoteSessionId,
}: WorkspaceIndexStatusCapsuleProps): ContextStatusSnapshot | keyof typeof READ_LABELS {
  // 同路径可以同时出现在多个窗格，且断线时会话 Provider 仍会保留旧代理。只认本窗格目标与在册服务。
  const available = useRemoteConversationAvailable();
  const resolveTarget = useCallback(
    (registry: ReturnType<typeof useRemoteWorkspaceSessionStore.getState>) => {
      const base = registry.baseServices;
      if (!available || !base || !workspacePath.trim()) return null;
      const route = resolveIndexTarget({ workspacePath, worktreeCwd, workspaceIdentity, remoteSessionId }, base, registry);
      // 同 session 重连时外层 accessor 和索引代理可能复用。冻结注册时的 agent 代理，
      // 不从旧 attachment 反查可变的当前代，也不借用活动页签的代理。
      const agent = route.attachment?.services.zcodeAgentService;
      return { ...route, agent };
    },
    [available, workspacePath, worktreeCwd, workspaceIdentity, remoteSessionId],
  );
  const target = useRemoteWorkspaceSessionStore(useShallow(resolveTarget));
  const [result, setResult] = useState<{
    target: IndexWorkspaceTarget;
    value: ContextStatusSnapshot | "unsupported" | "failed";
  } | null>(null);

  useEffect(() => {
    const service = target?.service;
    if (!target || typeof service?.listIndexStatuses !== "function") return;
    let disposed = false;
    // 聚焦补读可取代首读，但不能丢掉探测能力期间（包括同步订阅时）收到的有效推送。
    let probe: { pushed?: ContextStatusSnapshot } | undefined = {};
    let latestRead: { pushed: boolean } | undefined;
    let subscription: { dispose(): void } | undefined;
    const isCurrent = () => {
      if (disposed) return false;
      // 注册表换代早于 React 清理旧 effect，窗口聚焦与迟到推送都要复核原路由。
      const current = resolveTarget(useRemoteWorkspaceSessionStore.getState());
      return Boolean(current && current.agent === target.agent && sameIndexRoute(target, current));
    };
    if (!isCurrent()) return;

    const readStatus = async () => {
      if (!isCurrent()) return;
      const read = { pushed: false };
      latestRead = read;
      let response: ContextStatusSnapshot | "failed" | undefined;
      try {
        const statuses = await service.listIndexStatuses!([target.path], { startIndexing: false });
        if (!isCurrent() || latestRead !== read) return;
        response = statuses.find((item) => matchIndexSnapshot([target], item));
      } catch (cause) {
        if (!isCurrent()) return;
        // 缺方法是当前连接代的能力结论，即使更新的补读或推送先到也要停止本代订阅和轮询。
        if (isProxyMethodNotFoundError(cause, "listIndexStatuses")) {
          setResult({ target, value: "unsupported" });
          stop();
          return;
        }
        if (latestRead !== read) return;
        logger.debug("[workspace-index] 读取索引状态失败", { error: String(cause) });
        response = "failed";
      } finally {
        if (latestRead === read) latestRead = undefined;
      }
      // 读后到达的推送优先；更早的暂存推送只在本次补读失败或缺行时采用。
      if (!probe && read.pushed) return;
      const value = probe?.pushed && (read.pushed || !response || response === "failed")
        ? probe.pushed
        : response;
      probe = undefined;
      if (value) {
        setResult({ target, value });
      } else {
        // 缺失或归属冲突的快照不能清掉本代已有状态，也不能冒充「未启用」。
        setResult((previous) =>
          previous?.target === target ? previous : { target, value: "failed" },
        );
      }
    };

    try {
      subscription = service.onDidChangeStatus?.((snapshot) => {
        if (!isCurrent() || !matchIndexSnapshot([target], snapshot)) return;
        // 旧 Host 可能有事件却没有只读批查。探测期间只暂存，不能先闪出错误的启用状态。
        if (latestRead) latestRead.pushed = true;
        if (probe) probe.pushed = snapshot;
        else setResult({ target, value: snapshot });
      });
    } catch (cause) {
      logger.debug("[workspace-index] 订阅索引状态失败", { error: String(cause) });
    }
    const poll = () => void readStatus();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") poll();
    };
    // 慢线路一次读超过轮询周期时，不能每轮都作废尚未返回的读，否则胶囊会一直加载。
    const interval = window.setInterval(() => {
      if (!latestRead) poll();
    }, INDEX_STATUS_POLL_INTERVAL_MS);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    function disposeSubscription() {
      const currentSubscription = subscription;
      subscription = undefined;
      if (!currentSubscription) return;
      try {
        currentSubscription.dispose();
      } catch (cause) {
        // 旧 Host 的代理可能在断连后才执行 dispose；清理失败不能阻断胶囊的其他监听清理。
        logger.debug("[workspace-index] 注销索引状态订阅失败", { error: String(cause) });
      }
    }
    function stop() {
      if (disposed) return;
      disposed = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", poll);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      disposeSubscription();
    }
    poll();
    return stop;
  }, [resolveTarget, target]);

  if (!target?.service) return "offline";
  if (typeof target.service.listIndexStatuses !== "function") return "unsupported";
  // 切换路由的第一帧就隔离旧结果，不能等新 Host 返回才替换旧计数。
  return result?.target === target ? result.value : "loading";
}

export function WorkspaceIndexStatusCapsule(props: WorkspaceIndexStatusCapsuleProps) {
  const status = useWorkspaceIndexStatus(props);
  const tabStoreApi = useTabStoreApi();
  const { intl, locale } = useZCodeIntl();
  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);

  const handleOpenSettings = useCallback(() => {
    // 唯一管理入口是设置页的 contextEngine 分区：写入一次性意图后打开设置 tab。
    setPendingSettingsSection("contextEngine");
    tabStoreApi.getState().openSettingsTab();
  }, [tabStoreApi]);

  if (!props.workspacePath.trim()) return null;

  const snapshot = typeof status === "string" ? null : status;
  // 关闭后可能保留旧计数和运行标记；离线、能力缺失或仍在读也不是「未启用」。
  const indexEnabled = snapshot ? snapshot.indexEnabled !== false : undefined;
  const state = snapshot && indexEnabled ? resolveContextIndexState(snapshot) : undefined;
  const busy = status === "loading" || state === "building";
  const statusLabel = typeof status === "string"
    ? intl.formatMessage({ id: READ_LABELS[status] })
    : !indexEnabled
      ? intl.formatMessage({ id: "status.index.disabled" })
      : state && state !== "idle"
        ? intl.formatMessage({ id: STATE_LABELS[state] })
        : status.ready
          ? intl.formatMessage(
              { id: "status.index.readySummary" },
              { count: numberFormatter.format(status.symbolCount) },
            )
          : intl.formatMessage({ id: "settings.contextEngine.index.state.idle" });
  const lastIndexedAt = snapshot?.lastIndexedAt ?? null;
  const details = !snapshot || !indexEnabled ? [statusLabel] : [
    ...(state !== "idle" || !snapshot.ready ? [statusLabel] : []),
    ...(isContextVectorIndexing(snapshot)
      ? [intl.formatMessage({ id: "settings.contextEngine.dashboard.vectorBackfilling" })]
      : []),
    intl.formatMessage(
      { id: "status.index.files" },
      { count: numberFormatter.format(snapshot?.fileCount ?? 0) },
    ),
    intl.formatMessage(
      { id: "status.index.symbols" },
      { count: numberFormatter.format(snapshot?.symbolCount ?? 0) },
    ),
    ...(snapshot?.chunkCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.chunks" },
            { count: numberFormatter.format(snapshot.chunkCount) },
          ),
        ]
      : []),
    ...(snapshot?.edgeCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.edges" },
            { count: numberFormatter.format(snapshot.edgeCount) },
          ),
        ]
      : []),
    ...(snapshot.cochangeEdgeCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.cochange" },
            { count: numberFormatter.format(snapshot.cochangeEdgeCount) },
          ),
        ]
      : []),
    ...(snapshot.vectorCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.vectors" },
            { count: numberFormatter.format(snapshot.vectorCount) },
          ),
        ]
      : []),
    ...(snapshot.fileVectorCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.fileVectors" },
            { count: numberFormatter.format(snapshot.fileVectorCount) },
          ),
        ]
      : []),
    ...(snapshot.fileSummaryCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.fileSummaries" },
            { count: numberFormatter.format(snapshot.fileSummaryCount) },
          ),
        ]
      : []),
    ...(snapshot?.rerankEnabled ? [intl.formatMessage({ id: "status.index.rerankActive" })] : []),
    ...(snapshot?.watching ? [intl.formatMessage({ id: "status.index.watching" })] : []),
    lastIndexedAt
      ? intl.formatMessage(
          { id: "status.index.lastIndexed" },
          {
            time: new Date(lastIndexedAt).toLocaleString(locale, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            }),
          },
        )
      : intl.formatMessage({ id: "status.index.neverIndexed" }),
  ];
  const tooltipTitle = [...details, intl.formatMessage({ id: "status.index.openSettingsHint" })].join("\n");

  return (
    <ControlHintTooltip title={tooltipTitle} collisionPadding={12} triggerClassName="shrink">
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-status-capsule="workspace-index"
        data-testid="workspace-index-status-capsule"
        data-index-enabled={indexEnabled === undefined ? undefined : String(indexEnabled)}
        aria-label={tooltipTitle}
        onClick={handleOpenSettings}
        className="relative grid h-8 min-w-min max-w-64 shrink grid-cols-[auto_minmax(0,1fr)] gap-1.5 rounded-full border-[0.5px] border-input-border bg-input bg-clip-border pl-2 pr-2.5 text-ui-base shadow-(--shadow-composer-soft)"
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          {busy ? (
            <RefreshCwIcon className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <DatabaseIcon className="size-4" aria-hidden="true" />
          )}
        </span>
        <span data-capsule-label className="min-w-0 truncate text-ui-base">
          {statusLabel}
        </span>
      </Button>
    </ControlHintTooltip>
  );
}
