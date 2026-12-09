import {
  FileDiffIcon,
  FolderOpenIcon,
  GlobeIcon,
  MessageCirclePlus,
  MoonIcon,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCwIcon,
  ScrollTextIcon,
  ServerIcon,
  SettingsIcon,
  SquareTerminalIcon,
  SunIcon,
  WandSparkles,
} from "lucide-react";
import type { QuickPickCommandIcon } from "@/quickpick/quickPickCommands.js";

export const QUICK_PICK_ICON_BY_KIND = {
  browser: GlobeIcon,
  diff: FileDiffIcon,
  folder: FolderOpenIcon,
  message: MessageCirclePlus,
  mcp: ServerIcon,
  reload: RotateCwIcon,
  logs: ScrollTextIcon,
  settings: SettingsIcon,
  sidebarClose: PanelLeftClose,
  sidebarOpen: PanelLeftOpen,
  skills: WandSparkles,
  themeDark: MoonIcon,
  themeLight: SunIcon,
  terminal: SquareTerminalIcon,
} satisfies Record<QuickPickCommandIcon, typeof MessageCirclePlus>;
