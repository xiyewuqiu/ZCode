/** 按当前行展示动作。只转交既有回调，不读服务或另存操作目标。 */
import {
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
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { IndexWorkspaceRowState } from "./indexOverviewProjection.js";
import { getWorkspaceIndexActions } from "./indexRowActions.js";

export interface IndexRowActionHandlers {
  onRebuild(): void;
  onPause(): void;
  onResume(): void;
  onCancel(): void;
  onEnable(): void;
  onDisable(): void;
  onExport(): void;
  onDelete(): void;
}

export function IndexWorkspaceControls({
  row,
  intl,
  hostLabel,
  indexEnabled,
  onRebuild,
  onPause,
  onResume,
  onCancel,
  onEnable,
  onDisable,
  onExport,
  onDelete,
}: IndexRowActionHandlers & {
  row: IndexWorkspaceRowState;
  intl: IntlInstance;
  hostLabel: string;
  indexEnabled: boolean;
}) {
  const { snapshot, supportsLifecycle, supportsExport, supportsIndexToggle } = row;
  const rowIndexState = row.indexState;
  const enabling = row.pending === "enable";
  const rebuilding = row.pending === "rebuild";
  const busy = row.pending !== undefined;
  const building = rowIndexState === "building";
  const actions = getWorkspaceIndexActions(row);
  // 关闭索引不会删除磁盘库。两种状态共用相同的删除按钮，禁用条件与确认框一致。
  const deleteButton = actions.delete ? (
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
  ) : null;

  return (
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
          {deleteButton}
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
          {deleteButton}
        </>
      )}
    </div>
  );
}
