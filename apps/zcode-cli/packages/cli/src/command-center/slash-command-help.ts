import {
  BUILTIN_ZCODE_SLASH_COMMAND_HELP_ENTRIES,
  type BuiltinZCodeSlashCommandHelpEntry,
} from "@zcode/shared";

// shared 的 name 是 string；只接入命令中心实际分派的命令，不能把其他客户端新增的命令当成 /resume。
// 顺序、别名和用法均由共享表提供，CLI 本地草稿命令不属于服务协议。
const CLI_COMMAND_NAMES = [
  "help", "login", "logout", "compact", "init", "expert", "effort", "dwf", "fork", "locale",
  "mcp", "plugins", "mode", "model", "new", "resume", "rewind", "skill", "goal", "workflow", "enhance",
] as const;

export type SlashCommandName = (typeof CLI_COMMAND_NAMES)[number];
export type SlashCommandHelpEntry = BuiltinZCodeSlashCommandHelpEntry & { name: SlashCommandName };

const enhance: SlashCommandHelpEntry = {
  details: [
    "Enhances the current composer draft with the shared prompt enhancer.",
    "In the TUI, use /enhance <draft> or press Ctrl+P; the result stays editable and is never submitted automatically.",
    'Headless mode uses `zcode --enhance "<prompt>"` instead.',
  ],
  name: "enhance",
  summary: "Enhance the current prompt draft.",
  usage: "/enhance [draft]",
};

const sharedEntries = BUILTIN_ZCODE_SLASH_COMMAND_HELP_ENTRIES.filter(
  (entry): entry is SlashCommandHelpEntry => CLI_COMMAND_NAMES.some((name) => name === entry.name),
);

export const SLASH_COMMAND_HELP_ENTRIES: readonly SlashCommandHelpEntry[] = sharedEntries.some(
  (entry) => entry.name === enhance.name,
)
  ? sharedEntries
  : [...sharedEntries, enhance];
