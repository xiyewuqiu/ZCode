/**
 * 冷缓存预警横幅（Wave 0.2）。
 *
 * 只说明“再问一句将按全价重算”，不参与发送门禁：没有按钮禁用、没有确认框，
 * 关掉入口只关这条横幅。判定规则见 promptCacheColdWarning.ts。
 */
import { memo } from "react";
import { Info } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

export interface PromptCacheColdWarningProps {
  tokens: number;
  onDismiss: () => void;
}

export const PromptCacheColdWarning = memo(function PromptCacheColdWarning({
  tokens,
  onDismiss,
}: PromptCacheColdWarningProps) {
  const { intl, locale } = useZCodeIntl();
  const tokenLabel = formatCompactTokenNumber(locale, tokens, { maximumFractionDigits: 0 });
  return (
    <div
      role="status"
      data-testid="v4-prompt-cache-cold-warning"
      className="mb-3 flex w-full shrink-0 flex-wrap items-center gap-2 rounded-xl border-[0.5px] border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <Info aria-hidden="true" className="size-4 shrink-0 text-[var(--color-warning)]" />
      <p className="min-w-0 flex-1">
        {intl.formatMessage({ id: "chat.promptCacheColdWarning.body" }, { tokens: tokenLabel })}
      </p>
      <button
        type="button"
        className="shrink-0 rounded-md px-2 py-1 text-foreground-subtle hover:bg-hover"
        onClick={onDismiss}
      >
        {intl.formatMessage({ id: "chat.promptCacheColdWarning.dismiss" })}
      </button>
    </div>
  );
});
