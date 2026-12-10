/**
 * 当前工作区代码索引实时监控仪表盘卡片。
 * 订阅 Host IContextService 状态推送并在空闲/重建阶段按低开销同步计数。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DatabaseIcon, RefreshCwIcon } from "lucide-react";
import type { ContextStatusSnapshot } from "@zcode/shared";
import type { ContextServicePort } from "./contract.js";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

const INDEX_ACTIVE_POLL_MS = 3_000;
const INDEX_IDLE_POLL_MS = 15_000;

export function ContextIndexStatusCard({
  workspacePath,
  contextService,
}: {
  workspacePath?: string | null;
  contextService: ContextServicePort;
}) {
  const { intl, locale } = useZCodeIntl();
  const normalizedPath = workspacePath?.trim() ?? "";
  const [snapshot, setSnapshot] = useState<ContextStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(Boolean(normalizedPath));
  const [rebuilding, setRebuilding] = useState(false);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const formatCount = (value: number | undefined): string =>
    numberFormatter.format(value ?? 0);

  const readStatus = useCallback(async () => {
    if (!normalizedPath) return;
    const seq = ++seqRef.current;
    try {
      const next = await contextService.getStatus(normalizedPath);
      if (mountedRef.current && seq === seqRef.current) {
        setSnapshot(next);
        setLoading(false);
      }
    } catch (cause) {
      logger.debug("[context-engine-settings] 读取索引状态失败", {
        workspacePath: normalizedPath,
        error: cause instanceof Error ? cause.message : String(cause),
      });
      if (mountedRef.current) setLoading(false);
    }
  }, [contextService, normalizedPath]);

  useEffect(() => {
    if (!normalizedPath) {
      setSnapshot(null);
      setLoading(false);
      return;
    }
    let disposed = false;
    let subscription: { dispose(): void } | null = null;
    setLoading(true);
    try {
      subscription =
        contextService.onDidChangeStatus?.((next) => {
          if (!disposed && mountedRef.current && next.workspacePath === normalizedPath) {
            setSnapshot(next);
            setLoading(false);
          }
        }) ?? null;
    } catch {
      // 忽略订阅异常，回退轮询
    }
    void readStatus();
    return () => {
      disposed = true;
      subscription?.dispose();
    };
  }, [contextService, normalizedPath, readStatus]);

  const vectorBackfilling = Boolean(
    snapshot?.vectorEnabled &&
      (snapshot.chunkCount ?? 0) > 0 &&
      (snapshot.vectorCount ?? 0) < (snapshot.chunkCount ?? 0),
  );

  useEffect(() => {
    if (!normalizedPath) return;
    const delayMs =
      snapshot?.indexing || vectorBackfilling ? INDEX_ACTIVE_POLL_MS : INDEX_IDLE_POLL_MS;
    const timer = window.setInterval(() => {
      void readStatus();
    }, delayMs);
    return () => window.clearInterval(timer);
  }, [normalizedPath, readStatus, snapshot?.indexing, vectorBackfilling]);

  const handleRebuild = async () => {
    if (!normalizedPath || rebuilding) return;
    setRebuilding(true);
    const seq = ++seqRef.current;
    try {
      const next = await contextService.refresh(normalizedPath);
      if (mountedRef.current && seq === seqRef.current) {
        setSnapshot(next);
      }
    } catch (cause) {
      logger.warn("[context-engine-settings] 重建工作区索引失败", {
        workspacePath: normalizedPath,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      if (mountedRef.current) setRebuilding(false);
    }
  };

  if (!normalizedPath) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
          <DatabaseIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.contextEngine.dashboard.title" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.contextEngine.dashboard.noWorkspace" })}
          </div>
        </div>
      </div>
    );
  }

  const indexing = Boolean(snapshot?.indexing || rebuilding || (loading && !snapshot));
  const ready = snapshot?.ready === true;
  const totalVectors = (snapshot?.vectorCount ?? 0) + (snapshot?.fileVectorCount ?? 0);
  const vectorPercent =
    snapshot?.chunkCount && snapshot.chunkCount > 0
      ? Math.min(99, Math.floor(((snapshot.vectorCount ?? 0) / snapshot.chunkCount) * 100))
      : 0;
  const lastIndexedText = snapshot?.lastIndexedAt
    ? new Date(snapshot.lastIndexedAt).toLocaleString(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : intl.formatMessage({ id: "settings.contextEngine.dashboard.never" });

  const metrics: Array<{ labelId: string; value: string; sub?: string }> = [
    { labelId: "settings.contextEngine.dashboard.files", value: formatCount(snapshot?.fileCount) },
    { labelId: "settings.contextEngine.dashboard.symbols", value: formatCount(snapshot?.symbolCount) },
    { labelId: "settings.contextEngine.dashboard.chunks", value: formatCount(snapshot?.chunkCount) },
    {
      labelId: "settings.contextEngine.dashboard.summaries",
      value: formatCount(snapshot?.fileSummaryCount),
    },
    {
      labelId: "settings.contextEngine.dashboard.vectors",
      value: formatCount(totalVectors),
      sub:
        snapshot?.vectorEnabled || totalVectors > 0
          ? intl.formatMessage(
              { id: "settings.contextEngine.dashboard.vectorBreakdown" },
              {
                files: formatCount(snapshot?.fileVectorCount),
                chunks: formatCount(snapshot?.vectorCount),
              },
            )
          : undefined,
    },
    {
      labelId: "settings.contextEngine.dashboard.cochange",
      value: formatCount(snapshot?.cochangeEdgeCount),
    },
  ];

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.contextEngine.dashboard.title" })}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-ui-xs font-medium ${
                indexing
                  ? "bg-amber-500/12 text-amber-500"
                  : ready
                    ? "bg-emerald-500/12 text-emerald-500"
                    : "bg-surface text-foreground-subtle"
              }`}
              data-testid="context-engine-index-status-badge"
            >
              {indexing ? <Spinner className="size-3" /> : null}
              {intl.formatMessage({
                id: indexing
                  ? "settings.contextEngine.dashboard.indexing"
                  : ready
                    ? "settings.contextEngine.dashboard.ready"
                    : "settings.contextEngine.dashboard.idle",
              })}
            </span>
            {snapshot?.vectorEnabled ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-ui-xs text-foreground-subtle">
                {vectorBackfilling ? <Spinner className="size-2.5" /> : null}
                {vectorBackfilling
                  ? intl.formatMessage(
                      { id: "settings.contextEngine.dashboard.vectorBackfilling" },
                      { percent: vectorPercent },
                    )
                  : intl.formatMessage({ id: "settings.contextEngine.dashboard.vectorBadge" })}
              </span>
            ) : null}
            {snapshot?.rerankEnabled ? (
              <span className="rounded-full bg-surface px-2 py-0.5 text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "settings.contextEngine.dashboard.rerankBadge" })}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 truncate font-mono text-ui-xs text-foreground-subtle" title={normalizedPath}>
            {normalizedPath}
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 shrink-0 text-ui-xs"
          onClick={() => void handleRebuild()}
          disabled={rebuilding}
          data-testid="context-engine-rebuild-button"
        >
          <RefreshCwIcon className={`mr-1.5 size-3.5 ${rebuilding ? "animate-spin" : ""}`} />
          {intl.formatMessage({ id: "settings.contextEngine.dashboard.rebuild" })}
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {metrics.map((metric) => (
          <div
            key={metric.labelId}
            className="flex flex-col justify-between rounded-lg border border-border/70 bg-background/50 px-3 py-2"
          >
            <span className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage({ id: metric.labelId })}
            </span>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="text-ui-lg font-semibold tabular-nums text-foreground">
                {metric.value}
              </span>
              {metric.sub ? (
                <span className="truncate text-ui-caption tabular-nums text-foreground-subtle">
                  ({metric.sub})
                </span>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
        <span>
          {intl.formatMessage(
            { id: "settings.contextEngine.dashboard.gitLineage" },
            { count: formatCount(snapshot?.lineageCommits) },
          )}
        </span>
        <span>
          {intl.formatMessage(
            { id: "settings.contextEngine.dashboard.lastUpdated" },
            { time: lastIndexedText },
          )}
        </span>
      </div>
    </div>
  );
}
