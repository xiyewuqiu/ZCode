import type { ListZCodeSessionsOptions, ResolveLatestSessionOptions } from "@zcode/bootstrap";
import type { UiLocale } from "@zcode/i18n";
import type { TuiReadClipboardImage, TuiWriteClipboardText } from "@zcode/tui";
import type { resolveWorkspaceGitBranch } from "../tui-workspace-git.js";
import type { BootstrapModule } from "./runtime.js";

export interface CliSessionDependencies {
  listSessions?: (
    options: ListZCodeSessionsOptions,
  ) => ReturnType<BootstrapModule["listZCodeSessions"]>;
  resolveLatestSession?: (
    options: ResolveLatestSessionOptions,
  ) => ReturnType<BootstrapModule["resolveLatestSession"]>;
  resolveWorkspaceGitBranch?: typeof resolveWorkspaceGitBranch;
  readClipboardImage?: TuiReadClipboardImage;
  writeClipboardText?: TuiWriteClipboardText;
  runTui?: typeof import("@zcode/tui").runTui;
}

export type CliPermissionMode = "build" | "plan" | "edit" | "yolo" | "guarded";
export type CliRuntimeMode = CliPermissionMode | "auto";

export interface CliModeState {
  current?: CliRuntimeMode;
  override?: CliPermissionMode;
}

export interface CliTargetRequest {
  objective: string;
  replaceExisting: boolean;
}

export type ModeCapableApp = Awaited<ReturnType<BootstrapModule["createZCodeApp"]>> & {
  getMode?: () => CliRuntimeMode;
  setLocale?: (locale: UiLocale) => Promise<{ locale: "en-US" | "zh-CN" }>;
  setMode?: (mode: CliRuntimeMode) => Promise<{ mode: CliRuntimeMode }>;
};

export interface CliResumeRequest {
  continueSession: boolean;
  resumeSessionId?: string;
}
