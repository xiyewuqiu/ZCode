import { useMemo, useState, type CSSProperties, type PointerEvent } from "react";
import { Database } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { ZCodeContextUsageBreakdownItem, ZCodeModelCacheObservation } from "@zcode/shared";
import { TID_CHAT_CONTEXT_USAGE_TRIGGER } from "@zcode/shared/test-ids";
import {
  Context,
  ContextContent,
  ContextContentBody,
  ContextTrigger,
} from "@/components/ai-elements/context.js";
import { cn } from "@/components/lib/utils.js";
import { Progress } from "@/components/ui/progress.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

type ContextUsageBreakdownSource = ZCodeContextUsageBreakdownItem["source"];

interface ContextUsageBreakdownSegment {
  chars: number;
  percent: number;
  source: ContextUsageBreakdownSource;
}

const CONTEXT_PROGRESS_TONE_COLORS = [
  "var(--color-usage-chart-1)",
  "color-mix(in oklab, var(--color-usage-chart-1) 78%, var(--color-surface))",
  "color-mix(in oklab, var(--color-usage-chart-1) 58%, var(--color-surface))",
  "color-mix(in oklab, var(--color-usage-chart-1) 42%, var(--color-surface))",
  "color-mix(in oklab, var(--color-usage-chart-1) 28%, var(--color-surface))",
] as const;
const PERCENT_MAX = 100;
const CACHE_HIT_RATE_DISPLAY_THRESHOLD = 0.78;

export function formatContextUsageTokenCount(
  value: number,
  locale: string,
  options: { maximumFractionDigits?: number } = {},
): string {
  return formatCompactTokenNumber(locale, value, options);
}

export function formatContextUsageSummary({
  locale,
  percent,
  size,
  used,
}: {
  locale: string;
  percent: number;
  size: number;
  used: number;
}): string {
  const percentageFormatter = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
    style: "percent",
  });
  return `${formatContextUsageTokenCount(used, locale)}/${formatContextUsageTokenCount(
    size,
    locale,
    {
      maximumFractionDigits: 0,
    },
  )} (${percentageFormatter.format(percent)})`;
}

export function formatContextCacheHitRateLabel(
  hitRate: number | null | undefined,
  locale: string,
  options: { showBelowThreshold?: boolean } = {},
): string | null {
  if (hitRate == null || !Number.isFinite(hitRate) || hitRate < 0 || hitRate > 1) {
    return null;
  }

  // Only surface high cache hit rates in production so low noise does not distract from context usage.
  if (
    !options.showBelowThreshold &&
    hitRate < CACHE_HIT_RATE_DISPLAY_THRESHOLD
  ) {
    return null;
  }

  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
    style: "percent",
  }).format(hitRate);
}

function getBreakdownToneStyle(index: number): CSSProperties {
  return {
    backgroundColor:
      CONTEXT_PROGRESS_TONE_COLORS[
        Math.min(index, CONTEXT_PROGRESS_TONE_COLORS.length - 1)
      ] ?? CONTEXT_PROGRESS_TONE_COLORS[0],
  };
}

const BREAKDOWN_SOURCE_LABEL_ID: Record<ContextUsageBreakdownSource, string> = {
  messages: "chat.contextUsage.breakdown.messages",
  system_prompt: "chat.contextUsage.breakdown.systemPrompt",
  meta_user_context: "chat.contextUsage.breakdown.metaUserContext",
  skills: "chat.contextUsage.breakdown.skills",
  tool_prompt: "chat.contextUsage.breakdown.toolPrompt",
  system_tool_schemas: "chat.contextUsage.breakdown.systemTools",
  mcp_tool_schemas: "chat.contextUsage.breakdown.mcpTools",
};

const BREAKDOWN_SOURCE_ORDER: Record<ContextUsageBreakdownSource, number> = {
  messages: 0,
  system_prompt: 1,
  meta_user_context: 2,
  skills: 3,
  tool_prompt: 4,
  system_tool_schemas: 5,
  mcp_tool_schemas: 6,
};

export function buildContextUsageBreakdownSegments(
  breakdown: readonly ZCodeContextUsageBreakdownItem[] | undefined,
): ContextUsageBreakdownSegment[] {
  const charsBySource = new Map<ContextUsageBreakdownSource, number>();
  for (const item of breakdown ?? []) {
    if (!Number.isFinite(item.chars) || item.chars <= 0) {
      continue;
    }
    charsBySource.set(
      item.source,
      (charsBySource.get(item.source) ?? 0) + item.chars,
    );
  }

  const totalChars = [...charsBySource.values()].reduce(
    (sum, chars) => sum + chars,
    0,
  );
  if (totalChars <= 0) {
    return [];
  }

  return [...charsBySource.entries()]
    .map(([source, chars]) => ({
      chars,
      percent: chars / totalChars,
      source,
    }))
    .sort(
      (left, right) =>
        right.chars - left.chars ||
        BREAKDOWN_SOURCE_ORDER[left.source] -
          BREAKDOWN_SOURCE_ORDER[right.source],
    );
}

export function buildContextUsageProgressSegments(
  segments: readonly ContextUsageBreakdownSegment[],
) {
  return segments.map((segment, index) => ({
    id: segment.source,
    percent: segment.percent,
    style: getBreakdownToneStyle(index),
  }));
}

export function getRenderableTaskUsage<
  T extends { used: number; size: number; cacheObservation?: ZCodeModelCacheObservation },
>(taskUsage: T | null): T | null {
  if (!taskUsage) {
    return null;
  }

  if (
    !Number.isFinite(taskUsage.used) ||
    !Number.isFinite(taskUsage.size) ||
    taskUsage.used < 0 ||
    // 只有显式读零或写零时，协议水位仍为 0；此时只开放缓存明细，不伪造上下文占用率。
    (taskUsage.used === 0 && !taskUsage.cacheObservation) ||
    taskUsage.size <= 0
  ) {
    return null;
  }

  return taskUsage;
}

function CacheObservationDetails({
  observation,
  intl,
  numberFormatter,
}: {
  observation: ZCodeModelCacheObservation;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  numberFormatter: Intl.NumberFormat;
}) {
  // 估算和实测来自不同口径；读取或写入缺失时不能借用旧聚合的数字。
  const rows = [
    // 请求运行期间允许切换下一轮选型，这里只用本次执行时的模型快照。
    ["developerTools.network.provider", observation.providerId],
    ["developerTools.network.model", observation.modelId],
    ["chat.contextUsage.cacheObservation.estimatedPrefix", observation.expectedCacheableTokens],
    ["chat.contextUsage.cacheObservation.reportedRead", observation.cacheReadTokens],
    ["chat.contextUsage.cacheObservation.reportedWrite", observation.cacheWriteTokens],
  ] as const;
  // 三项都属于上一层的前缀估算，不是 provider 分项账单，也不是整个上下文的百分比。
  const prefixEstimates = [
    ["chat.contextUsage.breakdown.systemPrompt", observation.stableSystemTokens],
    ["settings.subagents.table.tools", observation.toolTokens],
    ["chat.contextUsage.breakdown.messages", observation.prefixMessageTokens],
  ] as const;
  // 无比较基线既可能是首次观测，也可能是历史替换后的重置；都不能据此宣称发生了驱逐。
  const explanation = observation.cacheMiss
    ? "chat.contextUsage.cacheObservation.miss"
    : !observation.coldSinceLastTurn
      ? null
      : observation.previousFingerprint === undefined
        ? "chat.contextUsage.cacheObservation.baseline"
        : "chat.contextUsage.cacheObservation.changed";

  return (
    <div className="space-y-1.5 border-t border-border pt-3 text-ui-sm text-foreground first:border-t-0 first:pt-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">
          {intl.formatMessage({ id: "chat.contextUsage.cacheObservation.title" })}
        </span>
        <span className="text-foreground-subtle">
          {intl.formatMessage({ id: "settings.usage.tokenUnit" })}
        </span>
      </div>
      <dl className="space-y-1">
        {rows.map(([id, value]) => (
          <div className="grid grid-cols-[minmax(0,1fr)_fit-content(60%)] items-baseline gap-x-2 gap-y-0.5" key={id}>
            <dt className="min-w-0 text-foreground-subtle">{intl.formatMessage({ id })}</dt>
            <dd className="min-w-0 text-right font-mono tabular-nums wrap-anywhere">
              {typeof value === "number"
                ? numberFormatter.format(value)
                : value || intl.formatMessage({ id: "chat.contextUsage.cacheObservation.missing" })}
            </dd>
            {id === "chat.contextUsage.cacheObservation.estimatedPrefix" ? (
              <dd className="col-span-2 flex flex-wrap gap-x-3 gap-y-0.5 ps-2 text-ui-xs text-foreground-subtle">
                {prefixEstimates.map(([label, tokens]) => (
                  <span key={label}>
                    {intl.formatMessage({ id: label })}{" "}
                    <span className="font-mono tabular-nums">≈{numberFormatter.format(tokens)}</span>
                  </span>
                ))}
              </dd>
            ) : null}
          </div>
        ))}
      </dl>
      {explanation ? (
        <p className="text-foreground-subtle">{intl.formatMessage({ id: explanation })}</p>
      ) : null}
    </div>
  );
}

export function ChatContextUsage({
  taskUsage,
  intl,
  locale,
}: {
  taskUsage: {
    used: number;
    size: number;
    cache?: { hitRate: number | null };
    cacheObservation?: ZCodeModelCacheObservation;
    breakdown?: ZCodeContextUsageBreakdownItem[];
  } | null;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  locale: string;
}) {
  const [contextOpen, setContextOpen] = useState(false);
  const renderableTaskUsage = getRenderableTaskUsage(taskUsage);
  const numberFormatter = useMemo(
    () => new Intl.NumberFormat(locale),
    [locale],
  );
  // 观测明细可单独更新；容量文案与累计命中率不要依赖整个请求投影对象。
  const used = renderableTaskUsage?.used;
  const size = renderableTaskUsage?.size;
  const hitRate = renderableTaskUsage?.cache?.hitRate;
  const contextUsageLabel = useMemo(() => {
    if (used === undefined || size === undefined) return null;
    if (used === 0) {
      return intl.formatMessage({ id: "chat.contextUsage.cacheObservation.title" });
    }
    return intl.formatMessage(
      { id: "chat.contextUsage" },
      { used: numberFormatter.format(used), total: numberFormatter.format(size) },
    );
  }, [intl, numberFormatter, size, used]);
  const cacheHitRateLabel = useMemo(
    () => formatContextCacheHitRateLabel(hitRate, locale, { showBelowThreshold: import.meta.env.DEV }),
    [hitRate, locale],
  );
  const breakdownSegments = useMemo(
    () => buildContextUsageBreakdownSegments(renderableTaskUsage?.breakdown),
    [renderableTaskUsage?.breakdown],
  );
  const progressSegments = useMemo(
    () => buildContextUsageProgressSegments(breakdownSegments),
    [breakdownSegments],
  );
  const percentageFormatter = useMemo(
    () =>
      new Intl.NumberFormat(locale, {
        maximumFractionDigits: 1,
        style: "percent",
      }),
    [locale],
  );

  if (!renderableTaskUsage || !contextUsageLabel) {
    return null;
  }

  // 实测读写可能只上报一个 0。此时没有上下文水位，圆环、进度和占比都会误导为已知 0%。
  const hasCapacityUsage = renderableTaskUsage.used > 0;
  const usagePercent = Math.min(renderableTaskUsage.used / renderableTaskUsage.size, 1);
  const triggerProps = {
    "aria-label": contextUsageLabel,
    "data-chat-toolbar-popover-trigger": "true",
    "data-testid": TID_CHAT_CONTEXT_USAGE_TRIGGER,
    className: "text-foreground-subtle",
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (
        !event.defaultPrevented &&
        event.pointerType === "touch" &&
        typeof window !== "undefined" &&
        window.matchMedia?.("(hover: none)").matches &&
        !contextOpen
      ) {
        setContextOpen(true);
      }
    },
  };

  return (
    <Context
      usedTokens={renderableTaskUsage.used}
      maxTokens={renderableTaskUsage.size}
      open={contextOpen}
      onOpenChange={setContextOpen}
    >
      {hasCapacityUsage ? (
        <ContextTrigger {...triggerProps} />
      ) : (
        <ContextTrigger>
          <Button type="button" variant="ghost" size="icon-md" {...triggerProps}>
            <Database aria-hidden="true" className="size-3.5" />
          </Button>
        </ContextTrigger>
      )}
      <ContextContent
        className="!w-80 max-w-(--radix-hover-card-content-available-width) max-h-(--radix-hover-card-content-available-height) overflow-y-auto !rounded-xl !shadow-md"
        side="top"
        sideOffset={2}
      >
        <ContextContentBody className="space-y-3">
          {hasCapacityUsage ? (
            <div className="space-y-2">
              <div className="flex min-w-0 mb-3 items-center gap-3">
                <span className="shrink-0 text-ui-base font-medium text-foreground">
                  {intl.formatMessage({ id: "chat.contextUsage.title" })}
                </span>
                <span className="ml-auto shrink-0 text-right font-mono text-ui-sm text-foreground-subtle">
                  {formatContextUsageSummary({
                    locale,
                    percent: usagePercent,
                    size: renderableTaskUsage.size,
                    used: renderableTaskUsage.used,
                  })}
                </span>
              </div>
              <Progress
                className="h-2 bg-surface"
                indicatorClassName="min-w-2"
                segments={progressSegments}
                value={usagePercent * PERCENT_MAX}
              />
            </div>
          ) : null}
          {hasCapacityUsage && (breakdownSegments.length > 0 || cacheHitRateLabel) ? (
            <>
              {breakdownSegments.length > 0 ? (
                <div
                  aria-label={intl.formatMessage({
                    id: "chat.contextUsage.breakdown",
                  })}
                  className="space-y-1.5"
                >
                  <div className="grid gap-1.5">
                    {breakdownSegments.map((segment, index) => (
                      <div
                        className="flex min-w-0 items-center gap-2 text-ui-sm"
                        key={segment.source}
                      >
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-sm border border-border"
                          style={getBreakdownToneStyle(index)}
                        />
                        <span className="min-w-0 truncate text-foreground-subtle">
                          {intl.formatMessage({
                            id: BREAKDOWN_SOURCE_LABEL_ID[segment.source],
                          })}
                        </span>
                        <span className="ml-auto min-w-10 shrink-0 text-right font-mono text-ui-sm tabular-nums text-foreground">
                          {percentageFormatter.format(segment.percent)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {cacheHitRateLabel ? (
                <div
                  className={cn(
                    "flex items-center justify-between gap-3 text-ui-sm",
                    breakdownSegments.length > 0 &&
                      "border-t border-border pt-3",
                  )}
                >
                  <span className="text-foreground-subtle">
                    {intl.formatMessage({
                      id: "chat.contextUsage.cacheHitRate",
                    })}
                  </span>
                  <span className="font-mono text-ui-sm text-foreground">
                    {cacheHitRateLabel}
                  </span>
                </div>
              ) : null}
            </>
          ) : null}
          {renderableTaskUsage.cacheObservation ? (
            <CacheObservationDetails
              observation={renderableTaskUsage.cacheObservation}
              intl={intl}
              numberFormatter={numberFormatter}
            />
          ) : null}
        </ContextContentBody>
      </ContextContent>
    </Context>
  );
}
