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
  const zh = (locale === "auto" || !locale ? detectedLocale : locale) === "zh-CN";
  const serviceHelp = zh ? [
    "  zcode attach <sessionId> [--read-only]  挂接现有服务会话，退出不停止任务",
    "  --service | --standalone  强制连接服务或独立执行；服务 -p 仅返回准入回执",
    "  --workspace-identity <identity> --remote-session-id <id>  远端连接（须成对）",
    "  服务发现：启动环境 ZCODE_EXTERNAL_API_TOKEN，可选 ZCODE_EXTERNAL_API_HOST / ZCODE_EXTERNAL_API_PORT",
  ] : [
    "  zcode attach <sessionId> [--read-only]  Attach to a service session; exit detaches only",
    "  --service | --standalone  Require the service or run locally; service -p returns admission only",
    "  --workspace-identity <identity> --remote-session-id <id>  Remote binding (both required)",
    "  Discovery: ZCODE_EXTERNAL_API_TOKEN, optional ZCODE_EXTERNAL_API_HOST / ZCODE_EXTERNAL_API_PORT",
  ];
  const lines = help.split("\n");
  const slashCommandsIndex = lines.findIndex((line) => line.trim() === "Slash Commands:");
  const insertAt =
    slashCommandsIndex > 0 && lines[slashCommandsIndex - 1]?.trim() === ""
      ? slashCommandsIndex - 1
      : slashCommandsIndex >= 0
        ? slashCommandsIndex
        : lines.length;
  lines.splice(insertAt, 0, ...(help.includes("--enhance") ? [] : [ENHANCE_HELP_LINE]), ...serviceHelp);
  return lines.join("\n");
}
