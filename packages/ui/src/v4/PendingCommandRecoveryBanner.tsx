import { memo } from "react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { PendingCommandEntry } from "@/v4/pendingCommandRegistry.js";

export interface PendingCommandRecoveryBannerProps {
  entry: PendingCommandEntry;
  onResend?: () => void;
  onDismiss: () => void;
}

/** 只展示账本已确认的恢复状态；未知结果不得按重启丢弃处理。 */
export const PendingCommandRecoveryBanner = memo(function PendingCommandRecoveryBanner({
  entry,
  onResend,
  onDismiss,
}: PendingCommandRecoveryBannerProps) {
  const { intl } = useZCodeIntl();
  // 结果未知不等于被丢弃；即使账本留有完整输入，也不能提供重发入口。
  const unknown = entry.recovery === "outcomeUnknown";
  const hasReplayPayload = entry.recovery === "discarded" && entry.replay.kind === "input";
  // 根因：恢复提示过去用了整块 warning 黄色，和同一 bottom dock 的普通 error
  // 形成了错误的视觉层级。这里复用 ChatErrorBanner 的默认 surface/border/foreground。
  // 敏感交互仅有摘要，不得冒充已丢弃的用户输入。结果未知仍需明确提示，不开放重发。
  if ((!unknown && !hasReplayPayload) || entry.recoveryDismissed) return null;
  return (
    <div
      role="status"
      data-state={entry.recovery}
      className="mb-3 flex w-full shrink-0 flex-wrap items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <p className="min-w-0 flex-1">
        {intl.formatMessage({
          id: unknown ? "chat.pendingCommand.outcomeUnknown" : "chat.pendingCommand.discarded",
        })}
      </p>
      {hasReplayPayload && onResend ? (
        <Button type="button" size="sm" onClick={onResend}>
          {intl.formatMessage({ id: "chat.pendingCommand.resend" })}
        </Button>
      ) : null}
      <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>
        {intl.formatMessage({ id: "chat.pendingCommand.dismiss" })}
      </Button>
    </div>
  );
});
