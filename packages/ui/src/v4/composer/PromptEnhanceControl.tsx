/**
 * Composer 提示词增强入口与还原胶囊。
 *
 * - 入口放在发送键左侧，图标克制；streaming 时切换为「增强中 + 停止」。
 * - 快捷键只在当前 composer 内生效：Mod+P 增强，Mod+Alt+Z 还原，Esc 取消。
 * - 还原胶囊浮在输入框右上角，只写入编辑器，不触发发送或清空附件。
 */
import { useEffect, type RefObject } from "react";
import { CircleAlertIcon, SparklesIcon, SquareIcon, Undo2Icon } from "lucide-react";
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import type { PromptEnhanceController } from "@/v4/composer/usePromptEnhance.js";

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
  const { canEnhance, error, snapshotCount, streaming } = controller;
  const canRestore = !streaming && snapshotCount > 0;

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
        // 浏览器/桌面壳的打印默认行为必须让位给 composer 增强。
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
    return (
      <span
        data-prompt-enhance-state="streaming"
        className="flex h-7 shrink-0 items-center gap-1 rounded-full pl-1.5 pr-0.5 text-ui-sm text-foreground-subtle"
      >
        <Spinner className="size-3.5" />
        <span className="whitespace-nowrap">{runningLabel}</span>
        <ControlHintTooltip title={stopLabel} shortcut="Esc">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={cancel}
            aria-label={stopLabel}
            data-testid="prompt-enhance-stop"
            className="rounded-full"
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

/** 输入框右上角的「还原原稿」胶囊；只在有成功增强快照时渲染。 */
export function PromptEnhanceRestorePill({
  controller,
}: {
  controller: PromptEnhanceController;
}) {
  const { intl } = useZCodeIntl();
  const apple = isAppleKeyboardPlatform();
  const restoreShortcut = apple ? "⌘⌥Z" : "Ctrl+Alt+Z";
  const restoreLabel = intl.formatMessage({ id: "chat.promptEnhance.restore" });
  if (controller.streaming || controller.snapshotCount === 0) return null;

  return (
    <ControlHintTooltip
      title={intl.formatMessage({ id: "chat.promptEnhance.restoreTooltip" })}
      shortcut={restoreShortcut}
      triggerClassName="pointer-events-auto"
    >
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={controller.restoreLatest}
        data-testid="prompt-enhance-restore"
        aria-label={`${restoreLabel} (${restoreShortcut})`}
        className="h-6 rounded-full border-border/60 bg-surface/90 px-2 text-ui-sm text-foreground-subtle shadow-sm backdrop-blur-md hover:bg-input hover:text-foreground"
      >
        <Undo2Icon className="size-3" />
        <span className="whitespace-nowrap">{restoreLabel}</span>
      </Button>
    </ControlHintTooltip>
  );
}
