/**
 * 工作区索引状态胶囊（输入框底部状态条）。
 *
 * 读取面只消费 `contextService.getStatus/refresh` 与 `onDidChangeStatus`：
 * - 12s 低频轮询，窗口重新聚焦/页面恢复可见时立即补读一次；
 * - 点击胶囊触发 refresh，不做隐藏的自动重建；
 * - workspacePath 变化时重新订阅并丢弃旧 workspace 快照。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DatabaseIcon, RefreshCwIcon } from "lucide-react";
import type { ContextStatusSnapshot } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

/** 轮询下限 5s；12s 足以覆盖索引进度变化，又避免 composer 常驻造成额外压力。 */
const INDEX_STATUS_POLL_INTERVAL_MS = 12_000;

interface StatusDisposable {
  dispose(): void;
}

export function WorkspaceIndexStatusCapsule({ workspacePath }: { workspacePath: string }) {
  const services = useOptionalServices();
  const service = services?.contextService ?? null;
  const { intl, locale } = useZCodeIntl();
  const [snapshot, setSnapshot] = useState<ContextStatusSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const requestSequenceRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const normalizedWorkspacePath = workspacePath.trim();

  useEffect(() => {
    if (!normalizedWorkspacePath || !service) {
      setSnapshot(null);
      setLoading(false);
      return;
    }
    let disposed = false;
    let subscription: StatusDisposable | null = null;
    setLoading(true);

    const readStatus = async (mode: "get" | "refresh") => {
      const sequence = ++requestSequenceRef.current;
      if (mode === "refresh" && mountedRef.current) setRefreshing(true);
      try {
        const next =
          mode === "refresh"
            ? await service.refresh(normalizedWorkspacePath)
            : await service.getStatus(normalizedWorkspacePath);
        // 同一胶囊的并发请求只允许最新一次提交，避免旧 workspace/旧读取覆盖新状态。
        if (!disposed && sequence === requestSequenceRef.current && mountedRef.current) {
          setSnapshot(next);
          setLoading(false);
        }
      } catch (cause) {
        logger.debug("[workspace-index] 读取索引状态失败", {
          workspacePath: normalizedWorkspacePath,
          error: cause instanceof Error ? cause.message : String(cause),
        });
        if (mountedRef.current) setLoading(false);
      } finally {
        if (mode === "refresh" && mountedRef.current) setRefreshing(false);
      }
    };

    // 先订阅再首读：Host 在读取期间发布的变更不能被丢失。
    try {
      subscription =
        service.onDidChangeStatus?.((next: ContextStatusSnapshot) => {
          if (disposed || next.workspacePath !== normalizedWorkspacePath) return;
          if (mountedRef.current) setSnapshot(next);
        }) ?? null;
    } catch (cause) {
      logger.debug("[workspace-index] 订阅索引状态失败", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
    void readStatus("get");

    const interval = window.setInterval(() => {
      void readStatus("get");
    }, INDEX_STATUS_POLL_INTERVAL_MS);
    const handleWindowFocus = () => void readStatus("get");
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") void readStatus("get");
    };
    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      disposed = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      subscription?.dispose();
    };
  }, [normalizedWorkspacePath, service]);

  const handleRefresh = useCallback(() => {
    if (!service || !normalizedWorkspacePath || refreshing) return;
    const sequence = ++requestSequenceRef.current;
    setRefreshing(true);
    void service
      .refresh(normalizedWorkspacePath)
      .then((next) => {
        if (sequence === requestSequenceRef.current && mountedRef.current) setSnapshot(next);
      })
      .catch((cause) => {
        logger.warn("[workspace-index] 刷新索引失败", {
          workspacePath: normalizedWorkspacePath,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      })
      .finally(() => {
        if (mountedRef.current) setRefreshing(false);
      });
  }, [normalizedWorkspacePath, refreshing, service]);

  if (!normalizedWorkspacePath || !service) return null;

  const ready = snapshot?.ready === true;
  const indexing = snapshot?.indexing === true;
  const busy = refreshing || (loading && !snapshot) || indexing;
  const statusLabel =
    (loading && !snapshot) || indexing
      ? intl.formatMessage({ id: "status.index.indexing" })
      : ready
        ? intl.formatMessage(
            { id: "status.index.readySummary" },
            { count: numberFormatter.format(snapshot?.symbolCount ?? 0) },
          )
        : intl.formatMessage({ id: "status.index.unavailable" });
  const lastIndexedAt = snapshot?.lastIndexedAt ?? null;
  const tooltipTitle = [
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
    ...(snapshot?.cochangeEdgeCount
      ? [
          intl.formatMessage(
            { id: "status.index.cochange" },
            { count: numberFormatter.format(snapshot.cochangeEdgeCount) },
          ),
        ]
      : []),
    ...(snapshot?.vectorEnabled || (snapshot?.vectorCount ?? 0) > 0
      ? [
          intl.formatMessage(
            { id: "status.index.vectors" },
            { count: numberFormatter.format(snapshot?.vectorCount ?? 0) },
          ),
        ]
      : []),
    ...(snapshot?.fileVectorCount
      ? [
          intl.formatMessage(
            { id: "status.index.fileVectors" },
            { count: numberFormatter.format(snapshot.fileVectorCount) },
          ),
        ]
      : []),
    ...(snapshot?.fileSummaryCount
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
    intl.formatMessage({ id: "status.index.refreshHint" }),
  ].join("\n");

  return (
    <ControlHintTooltip title={tooltipTitle} collisionPadding={12} triggerClassName="shrink">
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-status-capsule="workspace-index"
        data-testid="workspace-index-status-capsule"
        aria-label={tooltipTitle}
        aria-disabled={refreshing}
        onClick={handleRefresh}
        className="relative grid h-8 min-w-min max-w-64 shrink grid-cols-[auto_minmax(0,1fr)] gap-1.5 rounded-full border-[0.5px] border-input-border bg-input bg-clip-border pl-2 pr-2.5 text-ui-base shadow-(--shadow-composer-soft) aria-disabled:opacity-60"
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
