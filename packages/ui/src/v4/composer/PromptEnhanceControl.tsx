/**
 * Composer 提示词增强入口、多跳进度时间线、流式预览浮层及引用证据/对比还原胶囊（V3）。
 *
 * V3 与 V2 的差别（M6）：流式期间不再每 token 重写编辑器，进度也不再是"一个会变的标签"。
 * - 入口胶囊只显示阶段摘要，点击展开完整时间线（hop / 工具名 / 查询 / 阶段）；
 * - 流式正文只在只读预览浮层里滚动显示，编辑器在 `done` 之前逐字不变；
 * - 增强结果胶囊补上此前算了却没人看的元数据（符号、被剥离引用、外部检索、历史提交）。
 */
import { useEffect, useState, type RefObject } from "react";
import {
  CheckIcon,
  CircleAlertIcon,
  GitCompareArrowsIcon,
  ListTreeIcon,
  SparklesIcon,
  SquareIcon,
  Undo2Icon,
} from "lucide-react";
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import type { PromptEnhanceModePreference } from "@zcode/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Spinner } from "@/components/ui/spinner.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import type {
  PromptEnhanceController,
  PromptEnhanceProgressState,
  PromptEnhanceTimelineEntry,
} from "@/v4/composer/usePromptEnhance.js";

const SERVICE_UNAVAILABLE_ERROR = "prompt_enhance_service_unavailable";
const GENERIC_ENHANCE_ERRORS = new Set(["prompt_enhance_failed", "prompt_enhance_empty"]);

function resolveEnhanceErrorText(
  error: string,
  intl: ReturnType<typeof useZCodeIntl>["intl"],
): string {
  if (error === SERVICE_UNAVAILABLE_ERROR) {
    return intl.formatMessage({ id: "chat.promptEnhance.serviceUnavailable" });
  }
  if (GENERIC_ENHANCE_ERRORS.has(error)) {
    return intl.formatMessage({ id: "chat.promptEnhance.error" });
  }
  return error;
}

function formatProgressLabel(
  progress: PromptEnhanceProgressState | null,
  fallback: string,
  intl: ReturnType<typeof useZCodeIntl>["intl"],
): string {
  if (!progress) return fallback;
  switch (progress.stage) {
    case "collecting_context":
      return intl.formatMessage({ id: "chat.promptEnhance.stageCollecting" });
    case "retrieving":
      return intl.formatMessage({ id: "chat.promptEnhance.stageRetrieving" });
    case "agentic_hop": {
      const hopLabel =
        progress.hop !== undefined && progress.maxHops !== undefined
          ? intl.formatMessage(
              { id: "chat.promptEnhance.stageHop" },
              { hop: progress.hop, maxHops: progress.maxHops },
            )
          : fallback;
      return progress.toolName ? `${hopLabel} · ${progress.toolName}` : hopLabel;
    }
    case "drafting":
      return intl.formatMessage({ id: "chat.promptEnhance.stageDrafting" });
  }
}

/** 时间线一行：阶段/跳 + 工具名，查询预览另起一行等宽字体。 */
function PromptEnhanceTimelineList({
  entries,
  fallback,
}: {
  entries: readonly PromptEnhanceTimelineEntry[];
  fallback: string;
}) {
  const { intl } = useZCodeIntl();
  return (
    <ol
      className="max-h-56 space-y-1 overflow-y-auto pr-1"
      data-testid="prompt-enhance-timeline-list"
    >
      {entries.map((entry) => (
        <li key={entry.id} className="flex items-start gap-1.5 text-ui-xs">
          <span
            aria-hidden
            className="mt-1 size-1.5 shrink-0 rounded-full bg-foreground-subtle/60"
          />
          <div className="min-w-0 space-y-0.5">
            <div className="text-foreground">
              {formatProgressLabel(entry, fallback, intl)}
              {entry.toolName ? (
                <span className="ml-1 font-mono text-foreground-subtle">{entry.toolName}</span>
              ) : null}
            </div>
            {entry.query ? (
              <div className="truncate font-mono text-foreground-subtle">{entry.query}</div>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function PromptEnhanceControl({
  controller,
  composerRootRef,
}: {
  controller: PromptEnhanceController;
  composerRootRef: RefObject<HTMLDivElement | null>;
}) {
  const { intl } = useZCodeIntl();
  const apple = isAppleKeyboardPlatform();
  const enhanceShortcut = apple ? "⌘P" : "Ctrl+P";
  const enhanceLabel = intl.formatMessage({ id: "chat.promptEnhance.title" });
  const stopLabel = intl.formatMessage({ id: "chat.promptEnhance.stop" });
  const runningLabel = intl.formatMessage({ id: "chat.promptEnhance.running" });

  const { start, cancel, restoreLatest, dismissError } = controller;
  const { canEnhance, error, progress, snapshotCount, streaming } = controller;
  const canRestore = !streaming && snapshotCount > 0;
  const [timelineOpen, setTimelineOpen] = useState(false);

  useEffect(() => {
    function handleWindowKeydown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing || event.defaultPrevented) return;
      const root = composerRootRef.current;
      const activeElement = document.activeElement;
      if (!root || !(activeElement instanceof Node) || !root.contains(activeElement)) return;

      const appleKeyboard = isAppleKeyboardPlatform();
      const primaryModifier = appleKeyboard ? event.metaKey : event.ctrlKey;
      const key = event.key.toLowerCase();

      if (event.key === "Escape" && streaming) {
        const input = root.querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`);
        if (!input || !input.contains(activeElement)) return;
        event.preventDefault();
        cancel();
        return;
      }

      if (!primaryModifier || event.shiftKey) return;

      if (key === "p" && !event.altKey) {
        if (!canEnhance) return;
        event.preventDefault();
        start();
        return;
      }

      if (key === "z" && event.altKey && canRestore) {
        event.preventDefault();
        restoreLatest();
      }
    }

    window.addEventListener("keydown", handleWindowKeydown);
    return () => window.removeEventListener("keydown", handleWindowKeydown);
  }, [canEnhance, canRestore, cancel, composerRootRef, restoreLatest, start, streaming]);

  if (streaming) {
    const liveStatus = formatProgressLabel(progress, runningLabel, intl);
    return (
      <span
        data-prompt-enhance-state="streaming"
        className="flex h-7 max-w-56 shrink-0 items-center gap-1 rounded-full pl-1.5 pr-0.5 text-ui-sm text-foreground-subtle"
      >
        <Spinner className="size-3.5 shrink-0" />
        <span className="truncate whitespace-nowrap text-ui-xs">{liveStatus}</span>
        <Popover open={timelineOpen} onOpenChange={setTimelineOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={intl.formatMessage({ id: "chat.promptEnhance.timelineTitle" })}
              data-testid="prompt-enhance-timeline"
              className="shrink-0 rounded-full"
            >
              <ListTreeIcon className="size-3" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="end"
            className="w-[min(30rem,92vw)] space-y-2 rounded-xl border border-border bg-card p-3 shadow-lg"
          >
            <div className="text-ui-xs font-medium text-foreground">
              {intl.formatMessage({ id: "chat.promptEnhance.timelineTitle" })}
            </div>
            {controller.timeline.length > 0 ? (
              <PromptEnhanceTimelineList entries={controller.timeline} fallback={runningLabel} />
            ) : (
              <div className="text-ui-xs text-foreground-subtle">{runningLabel}</div>
            )}
          </PopoverContent>
        </Popover>
        <ControlHintTooltip title={stopLabel} shortcut="Esc">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={cancel}
            aria-label={stopLabel}
            data-testid="prompt-enhance-stop"
            className="shrink-0 rounded-full"
          >
            <SquareIcon className="size-2.5 fill-current" />
          </Button>
        </ControlHintTooltip>
      </span>
    );
  }

  return (
    <span className="flex shrink-0 items-center gap-1">
      {error ? (
        <ControlHintTooltip
          title={resolveEnhanceErrorText(error, intl)}
          description={intl.formatMessage({ id: "chat.promptEnhance.error" })}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={dismissError}
            aria-label={intl.formatMessage({ id: "chat.promptEnhance.dismissError" })}
            data-testid="prompt-enhance-error"
            className="rounded-full text-destructive"
          >
            <CircleAlertIcon className="size-3.5" />
          </Button>
        </ControlHintTooltip>
      ) : null}
      <ControlHintTooltip
        title={enhanceLabel}
        description={intl.formatMessage({ id: "chat.promptEnhance.actionDescription" })}
        shortcut={enhanceShortcut}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          disabled={!canEnhance}
          onClick={start}
          aria-label={enhanceLabel}
          data-testid="prompt-enhance-trigger"
          className="rounded-full text-foreground-subtle"
        >
          <SparklesIcon className="size-4" />
        </Button>
      </ControlHintTooltip>
    </span>
  );
}

/**
 * 流式预览浮层：挂在 Composer 上方的锚点插槽里。
 *
 * 硬约束：不可编辑、不可聚焦、不吃选区——`pointer-events-none` + `select-none` +
 * `aria-live="polite"`（只播报，不抢焦点）。用户在增强期间仍然可以 Ctrl+A / Esc 等操作，
 * 但这些操作只作用于真实编辑器，不会打到预览上。
 */
export function PromptEnhancePreview({ controller }: { controller: PromptEnhanceController }) {
  const { intl } = useZCodeIntl();
  if (!controller.streaming) return null;
  const runningLabel = intl.formatMessage({ id: "chat.promptEnhance.running" });
  const liveStatus = formatProgressLabel(controller.progress, runningLabel, intl);
  const preview = controller.previewText;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="prompt-enhance-preview"
      className="pointer-events-none mx-1 max-h-52 select-none overflow-hidden rounded-xl border border-border/70 bg-card/95 p-3 shadow-lg backdrop-blur-md"
    >
      <div className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
        <Spinner className="size-3 shrink-0" />
        <span className="truncate">{liveStatus}</span>
        <span className="ml-auto shrink-0 whitespace-nowrap text-ui-xs text-foreground-subtle/80">
          {intl.formatMessage({ id: "chat.promptEnhance.previewHint" })}
        </span>
      </div>
      <pre className="mt-2 max-h-36 overflow-hidden whitespace-pre-wrap break-words font-sans text-ui-xs text-foreground">
        {preview}
      </pre>
    </div>
  );
}

/** 输入框右上角的「证据/对比 + 还原原稿」胶囊栏；只在有增强记录时渲染。 */
export function PromptEnhanceRestorePill({ controller }: { controller: PromptEnhanceController }) {
  const { intl } = useZCodeIntl();
  const [compareOpen, setCompareOpen] = useState(false);
  const apple = isAppleKeyboardPlatform();
  const restoreShortcut = apple ? "⌘⌥Z" : "Ctrl+Alt+Z";
  const restoreLabel = intl.formatMessage({ id: "chat.promptEnhance.restore" });
  const compareLabel = intl.formatMessage({ id: "chat.promptEnhance.compare" });
  if (controller.streaming || controller.snapshotCount === 0) return null;

  const meta = controller.lastMetadata;
  const comparison = controller.lastComparison;
  const strategySummary = meta
    ? meta.strategy === "agentic"
      ? intl.formatMessage(
          { id: "chat.promptEnhance.strategyAgentic" },
          { hops: meta.hopsUsed, files: meta.groundedFiles.length },
        )
      : intl.formatMessage(
          { id: "chat.promptEnhance.strategyFast" },
          { files: meta.groundedFiles.length },
        )
    : null;

  const modes: readonly PromptEnhanceModePreference[] = ["auto", "fast", "deep"];
  const modeLabelMap: Record<PromptEnhanceModePreference, string> = {
    auto: intl.formatMessage({ id: "chat.promptEnhance.modeAuto" }),
    fast: intl.formatMessage({ id: "chat.promptEnhance.modeFast" }),
    deep: intl.formatMessage({ id: "chat.promptEnhance.modeDeep" }),
  };

  return (
    <div className="pointer-events-auto flex items-center gap-1.5">
      {comparison ? (
        <Popover open={compareOpen} onOpenChange={setCompareOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="prompt-enhance-compare"
              title={intl.formatMessage({ id: "chat.promptEnhance.compareTooltip" })}
              className="h-6 rounded-full border-border/60 bg-surface/90 px-2 text-ui-xs text-foreground-subtle shadow-sm backdrop-blur-md hover:bg-input hover:text-foreground"
            >
              <GitCompareArrowsIcon className="size-3" />
              <span className="whitespace-nowrap">{strategySummary ?? compareLabel}</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="end"
            className="w-[min(34rem,92vw)] space-y-3 rounded-xl border border-border bg-card p-3 shadow-lg"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {strategySummary ? (
                  <Badge variant="secondary" className="text-ui-xs">
                    {strategySummary}
                  </Badge>
                ) : null}
                {meta?.usedVectors ? (
                  <Badge variant="outline" className="text-ui-xs">
                    Vector
                  </Badge>
                ) : null}
                {meta?.usedRerank ? (
                  <Badge variant="outline" className="text-ui-xs">
                    Reranked
                  </Badge>
                ) : null}
                {meta?.usedCochange ? (
                  <Badge variant="outline" className="text-ui-xs">
                    Co-change
                  </Badge>
                ) : null}
                {meta?.usedLiveDiff ? (
                  <Badge variant="outline" className="text-ui-xs">
                    Diff
                  </Badge>
                ) : null}
              </div>
              <div className="flex items-center gap-1">
                {modes.map((m) => (
                  <Button
                    key={m}
                    type="button"
                    size="xs"
                    variant={controller.modePreference === m ? "secondary" : "ghost"}
                    onClick={() => controller.setModePreference(m)}
                    className="h-5 px-1.5 text-ui-xs"
                  >
                    {modeLabelMap[m]}
                  </Button>
                ))}
              </div>
            </div>

            {/*
              元数据此前只算不显：strippedCitationCount 是引用守卫是否真的跑过的证据，
              lineageCommits/externalRetrievalStatus 决定"这次增强到底看没看历史/外部资料"。
              没有这些，用户无法判断结果可信度，也无法反馈"为什么没锚到我的文件"。
            */}
            {meta ? (
              <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-foreground-subtle">
                {meta.lineageCommits > 0 ? (
                  <Badge variant="outline" className="font-mono text-ui-xs">
                    {intl.formatMessage(
                      { id: "chat.promptEnhance.metadataLineageCommits" },
                      { count: meta.lineageCommits },
                    )}
                  </Badge>
                ) : null}
                {meta.externalRetrievalStatus ? (
                  <Badge variant="outline" className="text-ui-xs">
                    {intl.formatMessage(
                      { id: "chat.promptEnhance.metadataExternalRetrieval" },
                      { status: meta.externalRetrievalStatus },
                    )}
                  </Badge>
                ) : null}
                {meta.strippedCitationCount ? (
                  <Badge variant="destructive" className="text-ui-xs">
                    {intl.formatMessage(
                      { id: "chat.promptEnhance.metadataCitationsStripped" },
                      { count: meta.strippedCitationCount },
                    )}
                  </Badge>
                ) : null}
                {meta.strippedExternalUrlCount ? (
                  <Badge variant="destructive" className="text-ui-xs">
                    {intl.formatMessage(
                      { id: "chat.promptEnhance.metadataUrlsStripped" },
                      { count: meta.strippedExternalUrlCount },
                    )}
                  </Badge>
                ) : null}
              </div>
            ) : null}

            {meta && meta.groundedFiles.length > 0 ? (
              <div className="space-y-1">
                <div className="text-ui-xs font-medium text-foreground-subtle">
                  {intl.formatMessage({ id: "chat.promptEnhance.groundedTitle" })}
                </div>
                <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
                  {meta.groundedFiles.map((filePath) => (
                    <Badge key={filePath} variant="outline" className="font-mono text-ui-xs">
                      {filePath}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}

            {meta && meta.groundedSymbols.length > 0 ? (
              <div className="space-y-1">
                <div className="text-ui-xs font-medium text-foreground-subtle">
                  {intl.formatMessage({ id: "chat.promptEnhance.groundedSymbolsTitle" })}
                </div>
                <div className="flex max-h-16 flex-wrap gap-1 overflow-y-auto">
                  {meta.groundedSymbols.map((symbol) => (
                    <Badge key={symbol} variant="outline" className="font-mono text-ui-xs">
                      {symbol}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1 rounded-lg border border-border/70 bg-background/60 p-2">
                <div className="text-ui-xs font-medium text-foreground-subtle">
                  {intl.formatMessage({ id: "chat.promptEnhance.compareOriginal" })}
                </div>
                <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-sans text-ui-xs text-foreground-subtle">
                  {comparison.original}
                </pre>
              </div>
              <div className="space-y-1 rounded-lg border border-border bg-input/40 p-2">
                <div className="text-ui-xs font-medium text-foreground">
                  {intl.formatMessage({ id: "chat.promptEnhance.compareEnhanced" })}
                </div>
                <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-sans text-ui-xs text-foreground">
                  {comparison.enhanced}
                </pre>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  setCompareOpen(false);
                  controller.restoreLatest();
                }}
                className="text-ui-xs"
              >
                <Undo2Icon className="mr-1 size-3" />
                {restoreLabel}
              </Button>
              <Button
                type="button"
                size="xs"
                onClick={() => {
                  setCompareOpen(false);
                  controller.dismissComparison();
                }}
                className="text-ui-xs"
              >
                <CheckIcon className="mr-1 size-3" />
                {intl.formatMessage({ id: "chat.promptEnhance.keepEnhanced" })}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      ) : null}

      <ControlHintTooltip
        title={intl.formatMessage({ id: "chat.promptEnhance.restoreTooltip" })}
        shortcut={restoreShortcut}
        triggerClassName="pointer-events-auto"
      >
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => {
            setCompareOpen(false);
            controller.restoreLatest();
          }}
          data-testid="prompt-enhance-restore"
          aria-label={`${restoreLabel} (${restoreShortcut})`}
          className="h-6 rounded-full border-border/60 bg-surface/90 px-2 text-ui-xs text-foreground-subtle shadow-sm backdrop-blur-md hover:bg-input hover:text-foreground"
        >
          <Undo2Icon className="size-3" />
          <span className="whitespace-nowrap">{restoreLabel}</span>
        </Button>
      </ControlHintTooltip>
    </div>
  );
}
