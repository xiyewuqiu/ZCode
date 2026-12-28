import { ControlHintTooltip, SidebarNativeTooltip } from "@/ControlHintTooltip.js";
import type { Locale } from "@zcode/shared";
import { DesktopCommandIds, LOCALE_NATIVE_NAMES, SUPPORTED_LOCALES } from "@zcode/shared";
import { TID_TASK_SETTINGS_BUTTON } from "@zcode/shared/test-ids";
import { lazy, memo, Suspense, useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  Bot,
  Globe2,
  Maximize,
  Palette,
  Settings,
  SlidersHorizontal,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { normalizeInterfaceMode } from "@/lib/interfaceMode.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useZCodeStore } from "@/store/StoreProvider.js";
import type { Theme } from "@/useTheme.js";

const DESKTOP_ZOOM_MIN_LEVEL = -3;
const DESKTOP_ZOOM_MAX_LEVEL = 5;

const LazyBotsDialog = lazy(() =>
  import("@/BotsDialog.js").then((module) => ({
    default: module.BotsDialog,
  })),
);

function WorkspaceBotsTrigger() {
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  const label = intl.formatMessage({ id: "bots.title" });

  return (
    <>
      <ControlHintTooltip title={label} side="top">
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          data-testid="sidebar-bots-button"
          className="text-foreground-subtle hover:bg-hover hover:text-foreground"
          aria-label={label}
          onClick={() => setOpen(true)}
        >
          <Bot className="size-4" />
        </Button>
      </ControlHintTooltip>
      {open ? (
        <Suspense fallback={null}>
          <LazyBotsDialog open={open} onOpenChange={setOpen} />
        </Suspense>
      ) : null}
    </>
  );
}

export const WorkspaceSidebarFooter = memo(function WorkspaceSidebarFooterComponent({
  className,
  theme,
  localeMenuValue,
  onLocaleChange,
  onThemeChange,
  onSettingsButtonClick,
  settingsButtonMode = "settings",
  isDesktop,
}: {
  className?: string;
  theme: Theme;
  localeMenuValue: Locale | "system";
  onLocaleChange: (value: string) => void;
  onThemeChange: (value: string) => void;
  onSettingsButtonClick: () => void;
  settingsButtonMode?: "settings" | "back";
  isDesktop?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const platform = usePlatform();
  const interfaceMode = useZCodeStore((state) => state.interfaceMode);
  const setInterfaceMode = useZCodeStore((state) => state.setInterfaceMode);
  const zoomInShortcutLabel = useShortcutCommandLabel("zoomIn");
  const zoomOutShortcutLabel = useShortcutCommandLabel("zoomOut");
  const resetZoomShortcutLabel = useShortcutCommandLabel("resetZoom");
  const settingsButtonLabel =
    settingsButtonMode === "back"
      ? intl.formatMessage({ id: "workspace.backToWorkspace" })
      : intl.formatMessage({ id: "settings.title" });
  const [preferencesMenuOpen, setPreferencesMenuOpen] = useState(false);
  const [desktopZoomLevel, setDesktopZoomLevel] = useState(0);

  const runDesktopZoomCommand = useCallback(
    (command: (typeof DesktopCommandIds)["ZoomIn" | "ZoomOut" | "ResetZoom"]) => {
      void platform.executeDesktopCommand(command);
    },
    [platform],
  );

  useEffect(() => {
    if (!isDesktop) {
      setDesktopZoomLevel(0);
      return;
    }

    let isCancelled = false;
    void platform.getDesktopZoomLevel?.().then((state) => {
      if (!isCancelled && Number.isFinite(state.zoomLevel)) {
        setDesktopZoomLevel(state.zoomLevel);
      }
    });

    const dispose = platform.onDesktopZoomLevelChanged?.((state) => {
      if (Number.isFinite(state.zoomLevel)) {
        setDesktopZoomLevel(state.zoomLevel);
      }
    });

    return () => {
      isCancelled = true;
      dispose?.();
    };
  }, [isDesktop, platform]);

  const canResetDesktopZoom = desktopZoomLevel !== 0;
  const canZoomIn = desktopZoomLevel < DESKTOP_ZOOM_MAX_LEVEL;
  const canZoomOut = desktopZoomLevel > DESKTOP_ZOOM_MIN_LEVEL;
  // 修复原因（2026-12-28）：外观按钮的提示和无障碍标签应复用设置页标题，避免显示不存在的键名。
  const appearanceLabel = intl.formatMessage({ id: "settings.appearanceTitle" });

  return (
    <footer className={cn("flex shrink-0 flex-col gap-2.5 px-4 pt-2 pb-4", className)}>
      <div className="flex items-center justify-between gap-2">
        <DropdownMenu open={preferencesMenuOpen} onOpenChange={setPreferencesMenuOpen}>
          <ControlHintTooltip
            title={appearanceLabel}
            side="top"
            open={preferencesMenuOpen ? false : undefined}
          >
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                data-testid="sidebar-preferences-trigger"
                className="text-foreground-subtle hover:bg-hover hover:text-foreground"
                aria-label={appearanceLabel}
              >
                <SlidersHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
          </ControlHintTooltip>
          <DropdownMenuContent side="top" align="start" className="w-60">
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Globe2 className="size-4" />
                {intl.formatMessage({ id: "settings.locale" })}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-48">
                <DropdownMenuRadioGroup value={localeMenuValue} onValueChange={onLocaleChange}>
                  <DropdownMenuRadioItem value="system">
                    {intl.formatMessage({ id: "sidebar.settings.systemDefault" })}
                  </DropdownMenuRadioItem>
                  {SUPPORTED_LOCALES.map((locale) => (
                    <DropdownMenuRadioItem key={locale} value={locale} lang={locale}>
                      {LOCALE_NATIVE_NAMES[locale]}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Palette className="size-4" />
                {intl.formatMessage({ id: "settings.themeMode" })}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-44">
                <DropdownMenuRadioGroup value={theme} onValueChange={onThemeChange}>
                  <DropdownMenuRadioItem value="system">
                    {intl.formatMessage({ id: "sidebar.settings.systemDefault" })}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="zai-dark">
                    {intl.formatMessage({ id: "sidebar.settings.theme.zai-dark" })}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="zai-light">
                    {intl.formatMessage({ id: "sidebar.settings.theme.zai-light" })}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <SlidersHorizontal className="size-4" />
                {intl.formatMessage({ id: "settings.interfaceMode" })}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-44">
                <DropdownMenuRadioGroup
                  value={interfaceMode}
                  onValueChange={(value) => setInterfaceMode(normalizeInterfaceMode(value))}
                >
                  <DropdownMenuRadioItem value="coding">
                    {intl.formatMessage({ id: "settings.interfaceMode.coding" })}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="office">
                    {intl.formatMessage({ id: "settings.interfaceMode.office" })}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {isDesktop ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <ZoomIn className="size-4" />
                    {intl.formatMessage({ id: "sidebar.settings.interfaceZoom" })}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-50">
                    <DropdownMenuItem
                      disabled={!canZoomIn}
                      onSelect={() => runDesktopZoomCommand(DesktopCommandIds.ZoomIn)}
                    >
                      <ZoomIn className="size-4" />
                      {intl.formatMessage({ id: "titleBar.menu.view.zoomIn" })}
                      <DropdownMenuShortcut>{zoomInShortcutLabel}</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!canZoomOut}
                      onSelect={() => runDesktopZoomCommand(DesktopCommandIds.ZoomOut)}
                    >
                      <ZoomOut className="size-4" />
                      {intl.formatMessage({ id: "titleBar.menu.view.zoomOut" })}
                      <DropdownMenuShortcut>{zoomOutShortcutLabel}</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!canResetDesktopZoom}
                      onSelect={() => runDesktopZoomCommand(DesktopCommandIds.ResetZoom)}
                    >
                      <Maximize className="size-4" />
                      {intl.formatMessage({ id: "titleBar.menu.view.actualSize" })}
                      <DropdownMenuShortcut>{resetZoomShortcutLabel}</DropdownMenuShortcut>
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex items-center gap-0.5">
          {isDesktop ? <WorkspaceBotsTrigger /> : null}
          <ControlHintTooltip title={settingsButtonLabel} side="top">
            <Button
              type="button"
              variant="ghost"
              size="icon-md"
              data-testid={TID_TASK_SETTINGS_BUTTON}
              className="text-foreground-subtle hover:bg-hover hover:text-foreground"
              aria-label={settingsButtonLabel}
              onClick={onSettingsButtonClick}
            >
              {settingsButtonMode === "back" ? (
                <ArrowLeft className="size-4" />
              ) : (
                <Settings className="size-4" />
              )}
            </Button>
          </ControlHintTooltip>
        </div>
      </div>
    </footer>
  );
});
