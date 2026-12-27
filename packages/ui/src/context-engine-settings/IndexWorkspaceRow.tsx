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
import { getWorkspaceIndexActions } from "./indexRowActions.js";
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

// 文件平台传回的是稳定错误码；其余操作保留 Host 的原始诊断。
const ACTION_ERROR_LABELS = new Map([
  ["save_failed", "fileActions.saveAsFailed"],
  ["file_too_large", "fileActions.saveAsTooLarge"],
  ["unsupported", "settings.contextEngine.index.actionUnsupported"],
]);

type BadgeTone = "neutral" | "active" | "ready" | "warning" | "error";

const BADGE_TONE_CLASS: Record<BadgeTone, string> = {
  neutral: "bg-surface text-foreground-subtle",
  active: "bg-progress-surface text-progress-surface-foreground",
  ready: "bg-success-surface text-success-surface-foreground",
  warning: "bg-warning-surface text-warning-surface-foreground",
  error: "bg-destructive-surface text-destructive-surface-foreground",
};

type IndexState = NonNullable<IndexWorkspaceRowState["indexState"]>;

const STATE_BADGES = {
  disabled: { tone: "neutral", id: "settings.contextEngine.index.state.disabled" },
  idle: { tone: "neutral", id: "settings.contextEngine.index.state.idle" },
  partial: { tone: "warning", id: "settings.contextEngine.index.state.idle" },
  building: { tone: "active", id: "settings.contextEngine.index.state.building" },
  paused: { tone: "warning", id: "settings.contextEngine.index.state.paused" },
  error: { tone: "error", id: "settings.contextEngine.index.state.error" },
  ready: { tone: "ready", id: "settings.contextEngine.index.state.ready" },
} as const;

function StateBadge({
  state,
  ready,
  partial,
}: {
  state: IndexState;
  ready: boolean;
  partial: boolean;
}) {
  const { intl } = useZCodeIntl();
  const badgeState = state === "idle" ? (ready ? "ready" : partial ? "partial" : "idle") : state;
  const { tone, id } = STATE_BADGES[badgeState];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-ui-xs font-medium ${BADGE_TONE_CLASS[tone]}`}
      data-index-state={badgeState}
      data-ready={String(ready)}
    >
      {tone === "active" ? <Spinner className="size-3" /> : null}
      {tone === "error" ? <CircleAlertIcon className="size-3" aria-hidden="true" /> : null}
      {intl.formatMessage({ id })}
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

function hasPartialIndexData(snapshot: NonNullable<IndexWorkspaceRowState["snapshot"]>): boolean {
  return Boolean(
    snapshot.lastIndexedAt !== null ||
    snapshot.fileCount > 0 ||
    snapshot.symbolCount > 0 ||
    (snapshot.chunkCount ?? 0) > 0 ||
    (snapshot.edgeCount ?? 0) > 0 ||
    (snapshot.vectorCount ?? 0) > 0 ||
    (snapshot.fileVectorCount ?? 0) > 0 ||
    (snapshot.fileSummaryCount ?? 0) > 0 ||
    (snapshot.cochangeEdgeCount ?? 0) > 0 ||
    (snapshot.indexBytes ?? 0) > 0
  );
}

export function IndexWorkspaceRow({
  row,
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
  const { snapshot, supportsLifecycle, supportsExport, supportsIndexToggle } = row;
  const hostLabel = row.target.hostLabel ?? intl.formatMessage({
    id: row.target.hostKey === "local" ? "settings.scope.localDevice" : "settings.machine.unknownRemote",
  });
  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  // 旧端缺少可选计数不是实测的零；只有历史提交数约定缺省为零。
  const formatCount = (value: number | undefined): string => value === undefined ? "—" : numberFormatter.format(value);

  // 缺快照是读取状态，不是开关状态。操作失败（例如导出失败）也不是索引构建失败。
  const rowIndexState = row.indexState;
  const indexEnabled = snapshot !== null && rowIndexState !== "disabled";
  const ready = indexEnabled && snapshot?.ready === true;
  const partial = Boolean(indexEnabled && snapshot && !ready && rowIndexState === "idle" && hasPartialIndexData(snapshot));
  const enabling = row.pending === "enable";
  const rebuilding = row.pending === "rebuild";
  const busy = row.pending !== undefined;
  const building = rowIndexState === "building";
  const actions = getWorkspaceIndexActions(row);
  // 正常关闭会保留旧摘要但把生命周期重置为 idle；关闭态显式 error 则是本次读摘要失败。
  // 行操作报错不能覆盖这条诊断，否则一次导出失败会把真正的索引错误藏起来。
  const indexError = indexEnabled
    ? snapshot?.lastError
    : snapshot?.indexState === "error"
      ? snapshot.lastError || intl.formatMessage({ id: "settings.contextEngine.index.readFailed" })
      : undefined;
  const actionErrorId = row.error && ACTION_ERROR_LABELS.get(row.error);
  const actionError = actionErrorId ? intl.formatMessage({ id: actionErrorId }) : row.error;

  const totalVectors = (snapshot?.vectorCount ?? 0) + (snapshot?.fileVectorCount ?? 0);
  const vectorEnabled = snapshot?.vectorEnabled === true;
  const vectorBackfilling = row.vectorIndexing;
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
      value: formatCount(snapshot?.vectorCount === undefined && snapshot?.fileVectorCount === undefined ? undefined : totalVectors),
      sub:
        vectorEnabled || totalVectors > 0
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

  // 旧摘要可能按已有行数标记通道；未完成代不能用于检索，停用向量后也不能借用旧计数。
  const channels = snapshot?.readyChannels;
  const channelEntries = channels
    ? [
        { id: "fts", labelId: "settings.contextEngine.index.channel.fts", ready: ready && channels.fts },
        {
          id: "symbols",
          labelId: "settings.contextEngine.index.channel.symbols",
          ready: ready && channels.symbols,
        },
        {
          id: "vectors",
          labelId: "settings.contextEngine.index.channel.vectors",
          ready: ready && vectorEnabled && channels.vectors,
        },
        {
          id: "graph",
          labelId: "settings.contextEngine.index.channel.graph",
          ready: ready && channels.graph,
        },
      ]
    : [];

  return (
    <div
      className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3.5 transition-colors hover:border-border-hover"
      data-testid={TID_SETTINGS_INDEX_ROW}
      data-workspace-key={row.target.workspaceKey}
      data-host-key={row.target.hostKey}
      data-workspace-path={row.target.path}
      data-workspace-opened={row.target.tabId ? "true" : "false"}
      data-active={active ? "true" : "false"}
      data-pending={row.pending ?? ""}
      data-index-enabled={snapshot ? String(indexEnabled) : undefined}
      data-index-state={partial ? "partial" : rowIndexState ?? row.readState}
      data-ready={snapshot ? String(ready) : undefined}
      onClick={onOpen}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 grow basis-56">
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
                { workspace: `${row.target.label} · ${hostLabel}` },
              )}
              onClick={(event) => {
                event.stopPropagation();
                onOpen();
              }}
            >
              {row.target.label}
            </button>
            <span className="max-w-full break-all text-ui-sm text-foreground-subtle" title={hostLabel}>
              {hostLabel}
            </span>
            {rowIndexState ? (
              <StateBadge state={rowIndexState} ready={ready} partial={partial} />
            ) : (
              <TinyBadge tone={row.readState === "failed" ? "warning" : "neutral"}>
                {intl.formatMessage({
                  id: row.readState === "offline"
                    ? "remote.status.offline"
                    : row.readState === "unsupported"
                      ? "settings.contextEngine.index.readUnsupported"
                      : row.readState === "failed"
                        ? "settings.contextEngine.index.readFailed"
                        : "common.loading",
                })}
              </TinyBadge>
            )}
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
            {indexEnabled && snapshot?.backend ? (
              <TinyBadge>
                {intl.formatMessage(
                  { id: "settings.contextEngine.index.backend" },
                  { backend: snapshot.backend },
                )}
              </TinyBadge>
            ) : null}
            {vectorBackfilling ? (
              <TinyBadge tone="active" badge="vector-indexing">
                <Spinner className="mr-1 inline size-2.5" />
                {intl.formatMessage({ id: "settings.contextEngine.dashboard.vectorBackfilling" })}
              </TinyBadge>
            ) : indexEnabled && vectorEnabled ? (
              <TinyBadge>
                {intl.formatMessage({ id: "settings.contextEngine.dashboard.vectorBadge" })}
              </TinyBadge>
            ) : null}
            {indexEnabled && snapshot?.rerankEnabled ? (
              <TinyBadge>
                {intl.formatMessage({ id: "settings.contextEngine.dashboard.rerankBadge" })}
              </TinyBadge>
            ) : null}
            {indexEnabled && snapshot?.truncated ? (
              <TinyBadge tone="warning" badge="truncated">
                {intl.formatMessage({ id: "settings.contextEngine.index.truncated" })}
              </TinyBadge>
            ) : null}
            {indexEnabled && (snapshot?.degradedFileCount ?? 0) > 0 ? (
              <TinyBadge tone="warning" badge="degraded">
                {intl.formatMessage(
                  { id: "settings.contextEngine.index.degraded" },
                  { count: formatCount(snapshot?.degradedFileCount) },
                )}
              </TinyBadge>
            ) : null}
            {indexEnabled && (snapshot?.failedFileCount ?? 0) > 0 ? (
              <TinyBadge tone="error" badge="failed">
                {intl.formatMessage(
                  { id: "settings.contextEngine.index.failedFiles" },
                  { count: formatCount(snapshot?.failedFileCount) },
                )}
              </TinyBadge>
            ) : null}
            {/* 只有缺字段才是未知。Host 实测为零的索引也必须显示 0 B。 */}
            {snapshot?.indexBytes !== undefined ? (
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
          role="group"
          aria-label={`${hostLabel} · ${row.target.path}`}
          aria-busy={busy}
          className="flex max-w-full flex-wrap items-center gap-1.5"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {!snapshot ? null : indexEnabled ? (
            <>
              {row.supportsRebuild ? (
                <ControlHintTooltip
                  title={intl.formatMessage({ id: "settings.contextEngine.index.rebuildHint" })}
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-ui-xs"
                    onClick={onRebuild}
                    disabled={busy || rowIndexState === "paused"}
                    data-testid={TID_SETTINGS_INDEX_ROW_REBUILD}
                  >
                    <RefreshCwIcon className={`size-3.5 ${rebuilding ? "animate-spin" : ""}`} />
                    {intl.formatMessage({ id: "settings.contextEngine.dashboard.rebuild" })}
                  </Button>
                </ControlHintTooltip>
              ) : null}
              {building && supportsLifecycle.cancel ? (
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
              {rowIndexState === "paused" && supportsLifecycle.resume ? (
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
              ) : null}
              {rowIndexState !== "paused" && supportsLifecycle.pause ? (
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
                  className="text-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground"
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
                  className="text-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground"
                >
                  <Trash2Icon className="size-3.5" aria-hidden="true" />
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>

      {!snapshot ? null : indexEnabled ? (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {metrics.map((metric) => (
              <div
                key={metric.key}
                data-metric={metric.key}
                data-value={metric.value}
                className="flex min-w-0 flex-col justify-between break-words rounded-lg border border-border/70 bg-background/50 px-3 py-2"
              >
                <span className="text-ui-xs text-foreground-subtle">
                  {intl.formatMessage({ id: metric.labelId })}
                </span>
                <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
                  <span className="min-w-0 text-ui-lg font-semibold tabular-nums text-foreground">
                    {metric.value}
                  </span>
                  {metric.sub ? (
                    <span className="min-w-0 text-ui-caption tabular-nums text-foreground-subtle">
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
                  {
                    id: snapshot.lineageIndexing
                      ? "settings.contextEngine.dashboard.gitLineageIndexing"
                      : "settings.contextEngine.dashboard.gitLineage",
                  },
                  { count: formatCount(snapshot.lineageCommits ?? 0) },
                )}
              </span>
              {channelEntries.map((channel) => {
                const status = intl.formatMessage({
                  id: channel.ready
                    ? "settings.contextEngine.index.state.ready"
                    : "settings.contextEngine.index.state.idle",
                });
                return (
                  <span
                    key={channel.id}
                    data-channel={channel.id}
                    data-ready={String(channel.ready)}
                    title={status}
                  >
                    <span aria-hidden="true">{channel.ready ? "●" : "○"}</span>{" "}
                    {intl.formatMessage({ id: channel.labelId })}
                    <span className="sr-only"> {status}</span>
                  </span>
                );
              })}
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

      {actionError !== undefined || indexError ? (
        <div
          role="alert"
          className="space-y-1 break-words rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
          data-role="error"
        >
          {actionError !== undefined ? (
            <p>
              {intl.formatMessage({ id: "settings.contextEngine.index.actionFailed" })} {actionError}
            </p>
          ) : null}
          {indexError && indexError !== actionError ? <p>{indexError}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
