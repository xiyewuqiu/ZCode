import { getZCodeCopy, type SupportedLocale, type UiLocale } from "@zcode/i18n";

const ENHANCE_HELP_LINE =
  '  --enhance <text>  Enhance a prompt and print the result without starting a session';

export function formatCliHelp(
  version: string,
  locale?: UiLocale,
  detectedLocale?: SupportedLocale,
): string {
  const help = getZCodeCopy(locale, detectedLocale).cli.help(version);
  // 本地化帮助表在 i18n 包内；--enhance 是 CLI 入口新增的快捷模式，这里补一行，
  // 已包含时不再重复（后续把文案迁进各 locale 时保持幂等）。
  if (help.includes("--enhance")) return help;
  const lines = help.split("\n");
  const slashCommandsIndex = lines.findIndex((line) => line.trim() === "Slash Commands:");
  const insertAt =
    slashCommandsIndex > 0 && lines[slashCommandsIndex - 1]?.trim() === ""
      ? slashCommandsIndex - 1
      : slashCommandsIndex >= 0
        ? slashCommandsIndex
        : lines.length;
  lines.splice(insertAt, 0, ENHANCE_HELP_LINE);
  return lines.join("\n");
}
