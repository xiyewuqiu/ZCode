/**
 * 全局索引管理页里的单行工作区索引状态。
 *
 * 这是旧 `ContextIndexStatusCard` 的唯一替代：指标项一个不少（文件/符号/chunk/摘要/向量/
 * 共变/历史提交/上次更新），另加 v3 要求的透明性信息（state、watching、backend、
 * readyChannels、lastError、truncated/degraded/failed、占用）。
 * 行本身不轮询、不订阅——数据由 `useIndexOverview` 统一提供。
 */
import { useMemo, type ReactNode } from "react";
import {
  CircleAlertIcon,
  DatabaseIcon,
  DownloadIcon,
  PauseIcon,
  PlayIcon,
  PowerIcon,
  PowerOffIcon,
  RefreshCwIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import type { ContextStatusSnapshot } from "@zcode/shared";
import {
  TID_SETTINGS_INDEX_ROW,
  TID_SETTINGS_INDEX_ROW_CANCEL,
  TID_SETTINGS_INDEX_ROW_DELETE,
  TID_SETTINGS_INDEX_ROW_DISABLE,
  TID_SETTINGS_INDEX_ROW_ENABLE,
  TID_SETTINGS_INDEX_ROW_EXPORT,
  TID_SETTINGS_INDEX_ROW_PAUSE,
  TID_SETTINGS_INDEX_ROW_REBUILD,
  TID_SETTINGS_INDEX_ROW_RESUME,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { resolveIndexRowActions } from "./indexRowActions.js";
import type { IndexWorkspaceRowState } from "./useIndexOverview.js";

/** 索引库占用展示；只在管理页使用，避免为了一个数字跨模块引依赖。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exponent;
  const digits = exponent === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[exponent]}`;
}

type BadgeTone = "neutral" | "active" | "ready" | "warning" | "error";

const BADGE_TONE_CLASS: Record<BadgeTone, string> = {
  neutral: "bg-surface text-foreground-subtle",
  active: "bg-amber-500/12 text-amber-500",
  ready: "bg-emerald-500/12 text-emerald-500",
  warning: "bg-amber-500/12 text-amber-600",
  error: "bg-destructive/12 text-destructive",
};

function StateBadge({
  snapshot,
  error,
  indexEnabled,
}: {
  snapshot: ContextStatusSnapshot | null;
  error?: string;
  /** v3 M4：未启用时状态徽标必须说「未启用」，不能显示成「未建库」误导用户去重建。 */
  indexEnabled: boolean;
}) {
  const { intl } = useZCodeIntl();
  const indexing = snapshot?.indexing === true;
  const indexState = snapshot?.indexState;
  let tone: BadgeTone = "neutral";
  let labelId = "settings.contextEngine.index.state.idle";
  if (!indexEnabled) {
    labelId = "settings.contextEngine.index.state.disabled";
  } else if (indexing || indexState === "building") {
    tone = "active";
    labelId = "settings.contextEngine.index.state.building";
  } else if (indexState === "paused") {
    tone = "warning";
    labelId = "settings.contextEngine.index.state.paused";
  } else if (indexState === "error" || error) {
    tone = "error";
    labelId = "settings.contextEngine.index.state.error";
  } else if (snapshot?.ready) {
    tone = "ready";
    labelId = "settings.contextEngine.index.state.ready";
  }
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-ui-xs font-medium ${BADGE_TONE_CLASS[tone]}`}
      data-index-state={
        !indexEnabled
          ? "disabled"
          : indexing || indexState === "building"
            ? "building"
            : (indexState ?? "idle")
      }
      data-ready={snapshot?.ready === true ? "true" : "false"}
    >
      {tone === "active" ? <Spinner className="size-3" /> : null}
      {tone === "error" ? <CircleAlertIcon className="size-3" aria-hidden="true" /> : null}
      {intl.formatMessage({ id: labelId })}
    </span>
  );
}

function TinyBadge({
  children,
  tone = "neutral",
  badge,
}: {
  children: ReactNode;
  tone?: BadgeTone;
  badge?: string;
}) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-ui-xs ${BADGE_TONE_CLASS[tone]}`}
      {...(badge ? { "data-badge": badge } : {})}
    >
      {children}
    </span>
  );
}

export function IndexWorkspaceRow({
  row,
  supportsLifecycle,
  supportsExport,
  supportsDelete,
  supportsIndexToggle,
  active,
  onOpen,
  onRebuild,
  onPause,
  onResume,
  onCancel,
  onEnable,
  onDisable,
  onExport,
  onDelete,
}: {
  row: IndexWorkspaceRowState;
  supportsLifecycle: boolean;
  supportsExport: boolean;
  supportsDelete: boolean;
  /** Host 是否实现启用/关闭开关；旧 Host 保持只读行，不伪造开关。 */
  supportsIndexToggle: boolean;
  active?: boolean;
  onOpen(): void;
  onRebuild(): void;
  onPause(): void;
  onResume(): void;
  onCancel(): void;
  onEnable(): void;
  onDisable(): void;
  onExport(): void;
  onDelete(): void;
}) {
  const { intl, locale } = useZCodeIntl();
  const snapshot = row.snapshot;
  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const formatCount = (value: number | undefined): string => numberFormatter.format(value ?? 0);

  // 旧 Host 没有 indexEnabled 字段：按已启用渲染，保持既有动作可见。
  const indexEnabled = !supportsIndexToggle || snapshot?.indexEnabled !== false;
  const enabling = row.pending === "enable";
  const disabling = row.pending === "disable";
  const rebuilding = row.pending === "rebuild";
  const deleting = row.pending === "delete";
  const exporting = row.pending === "export";
  const busy = rebuilding || deleting || exporting || enabling || disabling;
  const building = snapshot?.indexing === true || rebuilding || enabling;
  const rowIndexState = !indexEnabled
    ? "disabled"
    : building
      ? "building"
      : (snapshot?.indexState ?? "idle");
  // 没有任何计数、也没有状态 = 这个工作区还没建过索引。
  const neverIndexed = !snapshot || (snapshot.lastIndexedAt === null && snapshot.fileCount === 0);
  // 未启用行也必须能删除已落盘的索引库；规则集中在纯函数里，避免组件里两处分支各写一套。
  const actions = resolveIndexRowActions({
    supportsIndexToggle,
    supportsDelete,
    indexEnabled,
    busy,
    neverIndexed,
  });

  const totalVectors = (snapshot?.vectorCount ?? 0) + (snapshot?.fileVectorCount ?? 0);
  const vectorPercent =
    snapshot?.chunkCount && snapshot.chunkCount > 0
      ? Math.min(99, Math.floor(((snapshot.vectorCount ?? 0) / snapshot.chunkCount) * 100))
      : 0;
  const vectorBackfilling = Boolean(
    snapshot?.vectorEnabled && (snapshot.chunkCount ?? 0) > 0 && vectorPercent < 99,
  );
  const lastIndexedText = snapshot?.lastIndexedAt
    ? new Date(snapshot.lastIndexedAt).toLocaleString(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : intl.formatMessage({ id: "settings.contextEngine.dashboard.never" });

  const metrics: Array<{ key: string; labelId: string; value: string; sub?: string }> = [
    {
      key: "files",
      labelId: "settings.contextEngine.dashboard.files",
      value: formatCount(snapshot?.fileCount),
    },
    {
      key: "symbols",
      labelId: "settings.contextEngine.dashboard.symbols",
      value: formatCount(snapshot?.symbolCount),
    },
    {
      key: "chunks",
      labelId: "settings.contextEngine.dashboard.chunks",
      value: formatCount(snapshot?.chunkCount),
    },
    {
      key: "summaries",
      labelId: "settings.contextEngine.dashboard.summaries",
      value: formatCount(snapshot?.fileSummaryCount),
    },
    {
      key: "vectors",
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
      key: "cochange",
      labelId: "settings.contextEngine.dashboard.cochange",
      value: formatCount(snapshot?.cochangeEdgeCount),
    },
  ];

  const channels = snapshot?.readyChannels;
  const channelEntries = channels
    ? [
        { id: "fts", labelId: "settings.contextEngine.index.channel.fts", ready: channels.fts },
        {
          id: "symbols",
          labelId: "settings.contextEngine.index.channel.symbols",
          ready: channels.symbols,
        },
        {
          id: "vectors",
          labelId: "settings.contextEngine.index.channel.vectors",
          ready: channels.vectors,
        },
        {
          id: "graph",
          labelId: "settings.contextEngine.index.channel.graph",
          ready: channels.graph,
        },
      ]
    : [];

  return (
    <div
      className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3.5 transition-colors hover:border-border-hover"
      data-testid={TID_SETTINGS_INDEX_ROW}
      data-workspace-path={row.target.path}
      data-workspace-opened={row.target.opened ? "true" : "false"}
      data-active={active ? "true" : "false"}
      data-pending={row.pending ?? ""}
      data-index-enabled={indexEnabled ? "true" : "false"}
      data-index-state={rowIndexState}
      data-ready={snapshot?.ready === true ? "true" : "false"}
      onClick={onOpen}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-surface text-foreground-subtle">
              <DatabaseIcon className="size-3.5" aria-hidden="true" />
            </span>
            {/* 行整体可点（鼠标），同时保留一个真正的按钮承接键盘与读屏打开意图。 */}
            <button
              type="button"
              className="max-w-[16rem] truncate text-ui-base font-medium text-foreground hover:underline"
              aria-label={intl.formatMessage(
                { id: "settings.contextEngine.index.openWorkspace" },
                { workspace: row.target.label },
              )}
              onClick={(event) => {
                event.stopPropagation();
                onOpen();
              }}
            >
              {row.target.label}
            </button>
            <StateBadge snapshot={snapshot} error={row.error} indexEnabled={indexEnabled} />
            {active ? (
              <TinyBadge>
                {intl.formatMessage({ id: "settings.contextEngine.index.currentWorkspace" })}
              </TinyBadge>
            ) : null}
            {indexEnabled && snapshot?.watching ? (
              <TinyBadge>
                {intl.formatMessage({ id: "settings.contextEngine.index.watching" })}
              </TinyBadge>
            ) : null}
            {snapshot?.backend ? (
              <TinyBadge>
                {intl.formatMessage(
                  { id: "settings.contextEngine.index.backend" },
                  { backend: snapshot.backend },
                )}
              </TinyBadge>
            ) : null}
            {snapshot?.vectorEnabled ? (
              <TinyBadge>
                {vectorBackfilling ? <Spinner className="mr-1 inline size-2.5" /> : null}
                {vectorBackfilling
                  ? intl.formatMessage(
                      { id: "settings.contextEngine.dashboard.vectorBackfilling" },
                      { percent: vectorPercent },
                    )
                  : intl.formatMessage({ id: "settings.contextEngine.dashboard.vectorBadge" })}
              </TinyBadge>
            ) : null}
            {snapshot?.rerankEnabled ? (
              <TinyBadge>
                {intl.formatMessage({ id: "settings.contextEngine.dashboard.rerankBadge" })}
              </TinyBadge>
            ) : null}
            {snapshot?.truncated ? (
              <TinyBadge tone="warning" badge="truncated">
                {intl.formatMessage({ id: "settings.contextEngine.index.truncated" })}
              </TinyBadge>
            ) : null}
            {(snapshot?.degradedFileCount ?? 0) > 0 ? (
              <TinyBadge tone="warning" badge="degraded">
                {intl.formatMessage(
                  { id: "settings.contextEngine.index.degraded" },
                  { count: formatCount(snapshot?.degradedFileCount) },
                )}
              </TinyBadge>
            ) : null}
            {(snapshot?.failedFileCount ?? 0) > 0 ? (
              <TinyBadge tone="error" badge="failed">
                {intl.formatMessage(
                  { id: "settings.contextEngine.index.failedFiles" },
                  { count: formatCount(snapshot?.failedFileCount) },
                )}
              </TinyBadge>
            ) : null}
            {snapshot?.indexBytes ? (
              <TinyBadge>
                {intl.formatMessage(
                  { id: "settings.contextEngine.index.bytes" },
                  { size: formatBytes(snapshot.indexBytes) },
                )}
              </TinyBadge>
            ) : null}
          </div>
          <div
            className="mt-1 truncate font-mono text-ui-xs text-foreground-subtle"
            title={row.target.path}
          >
            {row.target.path}
          </div>
        </div>
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {indexEnabled ? (
            <>
              <ControlHintTooltip
                title={intl.formatMessage({ id: "settings.contextEngine.index.rebuildHint" })}
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-ui-xs"
                  onClick={onRebuild}
                  disabled={busy}
                  data-testid={TID_SETTINGS_INDEX_ROW_REBUILD}
                >
                  <RefreshCwIcon className={`size-3.5 ${rebuilding ? "animate-spin" : ""}`} />
                  {intl.formatMessage({ id: "settings.contextEngine.dashboard.rebuild" })}
                </Button>
              </ControlHintTooltip>
              {supportsLifecycle ? (
                <>
                  {building ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={onCancel}
                      disabled={busy}
                      aria-label={intl.formatMessage({ id: "settings.contextEngine.index.cancel" })}
                      data-testid={TID_SETTINGS_INDEX_ROW_CANCEL}
                    >
                      <SquareIcon className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                  {snapshot?.indexState === "paused" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={onResume}
                      disabled={busy}
                      aria-label={intl.formatMessage({ id: "settings.contextEngine.index.resume" })}
                      data-testid={TID_SETTINGS_INDEX_ROW_RESUME}
                    >
                      <PlayIcon className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={onPause}
                      disabled={busy || !building}
                      aria-label={intl.formatMessage({ id: "settings.contextEngine.index.pause" })}
                      data-testid={TID_SETTINGS_INDEX_ROW_PAUSE}
                    >
                      <PauseIcon className="size-3.5" aria-hidden="true" />
                    </Button>
                  )}
                </>
              ) : null}
              {supportsExport ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={onExport}
                  disabled={busy}
                  aria-label={intl.formatMessage({ id: "settings.contextEngine.index.export" })}
                  data-testid={TID_SETTINGS_INDEX_ROW_EXPORT}
                >
                  <DownloadIcon className="size-3.5" aria-hidden="true" />
                </Button>
              ) : null}
              {actions.delete ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={onDelete}
                  disabled={actions.deleteDisabled}
                  aria-label={intl.formatMessage({ id: "settings.contextEngine.index.delete" })}
                  data-testid={TID_SETTINGS_INDEX_ROW_DELETE}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2Icon className="size-3.5" aria-hidden="true" />
                </Button>
              ) : null}
              {supportsIndexToggle ? (
                <ControlHintTooltip
                  title={intl.formatMessage({ id: "settings.contextEngine.index.disableHint" })}
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={onDisable}
                    disabled={busy}
                    aria-label={intl.formatMessage({ id: "settings.contextEngine.index.disable" })}
                    data-testid={TID_SETTINGS_INDEX_ROW_DISABLE}
                  >
                    <PowerOffIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                </ControlHintTooltip>
              ) : null}
            </>
          ) : (
            <>
              {/* 未启用：主动作是「启用索引」；不变的状态面不渲染重建/暂停，避免用户以为索引正在跑。 */}
              {actions.enable ? (
                <ControlHintTooltip
                  title={intl.formatMessage({ id: "settings.contextEngine.index.enableActionHint" })}
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-ui-xs"
                    onClick={onEnable}
                    disabled={busy}
                    data-testid={TID_SETTINGS_INDEX_ROW_ENABLE}
                  >
                    {enabling ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <PowerIcon className="size-3.5" aria-hidden="true" />
                    )}
                    {intl.formatMessage({ id: "settings.contextEngine.index.enable" })}
                  </Button>
                </ControlHintTooltip>
              ) : null}
              {/*
              未启用行也必须有删除：关闭索引只停构建与监听、磁盘库还在，用户要清掉这份遗留库时
              不该被迫「先启用再删除」（那会顺带又建一次库）。关闭态摘要可能缺计数，删除不按
              neverIndexed 禁用——deleteIndex 对不存在的库是幂等 no-op，删完行仍是未启用。
            */}
              {actions.delete ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={onDelete}
                  disabled={actions.deleteDisabled}
                  aria-label={intl.formatMessage({ id: "settings.contextEngine.index.delete" })}
                  data-testid={TID_SETTINGS_INDEX_ROW_DELETE}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2Icon className="size-3.5" aria-hidden="true" />
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>

      {indexEnabled ? (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {metrics.map((metric) => (
          <div
            key={metric.key}
            data-metric={metric.key}
            data-value={metric.value}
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
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {intl.formatMessage(
              { id: "settings.contextEngine.dashboard.gitLineage" },
              { count: formatCount(snapshot?.lineageCommits) },
            )}
          </span>
          {channelEntries.map((channel) => (
            <span
              key={channel.id}
              data-channel={channel.id}
              data-ready={channel.ready ? "true" : "false"}
              className={channel.ready ? "text-foreground-subtle" : "text-foreground-subtlest"}
            >
              {channel.ready ? "●" : "○"} {intl.formatMessage({ id: channel.labelId })}
            </span>
          ))}
        </div>
        <span>
          {intl.formatMessage(
            { id: "settings.contextEngine.dashboard.lastUpdated" },
            { time: lastIndexedText },
          )}
        </span>
      </div>
        </>
      ) : (
        // 关闭态保持一行，不展示全空指标：用户要看到的是「没开」而不是「全是 0」。
        <p className="text-ui-xs text-foreground-subtle" data-role="index-disabled-hint">
          {intl.formatMessage({ id: "settings.contextEngine.index.disabledRowHint" })}
        </p>
      )}

      {row.error || snapshot?.lastError ? (
        <div
          className="rounded-lg bg-destructive-surface px-3 py-2 text-ui-xs text-destructive-surface-foreground"
          data-role="error"
        >
          {row.error ?? snapshot?.lastError}
        </div>
      ) : null}
    </div>
  );
}
