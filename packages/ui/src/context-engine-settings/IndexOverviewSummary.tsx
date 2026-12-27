/**
 * 全局索引汇总条（管理页第一屏）。
 *
 * 只做展示：数字全部来自 `useIndexOverview` 的单一读取，不在这里发起任何请求。
 */
import { useMemo } from "react";
import { DatabaseIcon } from "lucide-react";
import { TID_SETTINGS_INDEX_SUMMARY } from "@zcode/shared/test-ids";
import type { ContextIndexRootInfo } from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { IndexOverviewTotals } from "./useIndexOverview.js";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exponent;
  const digits = exponent === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[exponent]}`;
}

export function IndexOverviewSummary({
  totals,
  rootInfo,
  supportsList,
  readError,
}: {
  totals: IndexOverviewTotals;
  rootInfo: ContextIndexRootInfo | null;
  supportsList: boolean;
  readError?: string;
}) {
  const { intl, locale } = useZCodeIntl();
  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const formatCount = (value: number): string => numberFormatter.format(value);
  // 离线、旧端或首读尚未完成都不是未启用；说明汇总覆盖范围，不另存一份开关状态。
  const unreadCount = totals.workspaceCount - totals.enabledCount - totals.disabledCount;

  const metrics: Array<{ key: string; labelId: string; value: string; warn?: boolean }> = [
    {
      key: "workspaces",
      labelId: "settings.contextEngine.index.summary.workspaces",
      value: formatCount(totals.workspaceCount),
    },
    {
      key: "enabled",
      labelId: "settings.contextEngine.index.summary.enabled",
      value: formatCount(totals.enabledCount),
    },
    {
      key: "disabled",
      labelId: "settings.contextEngine.index.summary.disabled",
      value: formatCount(totals.disabledCount),
    },
    {
      key: "files",
      labelId: "settings.contextEngine.index.summary.files",
      value: formatCount(totals.fileCount),
    },
    {
      key: "chunks",
      labelId: "settings.contextEngine.index.summary.chunks",
      value: formatCount(totals.chunkCount),
    },
    {
      key: "symbols",
      labelId: "settings.contextEngine.index.summary.symbols",
      value: formatCount(totals.symbolCount),
    },
    {
      key: "vectors",
      labelId: "settings.contextEngine.index.summary.vectors",
      value: formatCount(totals.vectorCount),
    },
    {
      key: "building",
      labelId: "settings.contextEngine.index.summary.building",
      value: formatCount(totals.buildingCount),
    },
    {
      key: "failed",
      labelId: "settings.contextEngine.index.summary.failed",
      value: formatCount(totals.failedCount),
      warn: totals.failedCount > 0,
    },
    {
      key: "bytes",
      labelId: "settings.contextEngine.index.summary.bytes",
      value: formatBytes(totals.totalBytes),
    },
  ];

  return (
    <div
      className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3.5"
      data-testid={TID_SETTINGS_INDEX_SUMMARY}
      data-workspace-count={totals.workspaceCount}
      data-enabled-count={totals.enabledCount}
      data-disabled-count={totals.disabledCount}
      data-building-count={totals.buildingCount}
      data-failed-count={totals.failedCount}
      data-total-bytes={totals.totalBytes}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-surface text-foreground-subtle">
            <DatabaseIcon className="size-3.5" aria-hidden="true" />
          </span>
          <span className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.contextEngine.index.title" })}
          </span>
        </div>
        {rootInfo ? (
          <span
            className="max-w-full truncate font-mono text-ui-xs text-foreground-subtle"
            title={rootInfo.root}
            data-role="root-path"
          >
            {rootInfo.root}
          </span>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-5">
        {metrics.map((metric) => (
          <div
            key={metric.key}
            className="flex min-w-0 flex-col justify-between break-words rounded-lg border border-border/70 bg-background/50 px-3 py-2"
            data-metric={metric.key}
          >
            <span className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage({ id: metric.labelId })}
            </span>
            <span
              className={`mt-1 text-ui-lg font-semibold tabular-nums ${
                metric.warn ? "text-destructive" : "text-foreground"
              }`}
            >
              {metric.value}
            </span>
          </div>
        ))}
      </div>

      {!supportsList || readError || unreadCount > 0 ? (
        <p role="status" className="text-ui-sm text-foreground-subtle" data-role="read-notice">
          {readError ?? (supportsList
            ? intl.formatMessage(
                { id: "settings.contextEngine.index.summary.unread" },
                { count: formatCount(unreadCount) },
              )
            : intl.formatMessage({ id: "settings.contextEngine.index.readUnsupported" }))}
        </p>
      ) : null}
    </div>
  );
}
