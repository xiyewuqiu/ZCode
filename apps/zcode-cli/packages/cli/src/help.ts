import { getZCodeCopy, type SupportedLocale, type UiLocale } from "@zcode/i18n";
import type { DynamicWorkflowMode } from "@zcode/shared";
import { listSlashCommandSuggestions } from "./command-center.js";
import { DEFAULT_CLI_WORKFLOW_MODE } from "./workflow-mode.js";

export function formatCliHelp(
  version: string,
  locale?: UiLocale,
  detectedLocale?: SupportedLocale,
  workflowMode: DynamicWorkflowMode = DEFAULT_CLI_WORKFLOW_MODE,
): string {
  // 修复原因（2026-12-27）：语言包手写的命令表漏项且不识别工作流模式。
  // 与独立 TUI 共用候选，进程帮助不做工作区发现，也不再按翻译后的标题插行。
  const { cli } = getZCodeCopy(locale, detectedLocale);
  const slashCommands = listSlashCommandSuggestions(undefined, { workflowMode })
    .map(({ name, usage, summary }) => `  ${usage}  ${cli.slashCommandSummaries?.[name] ?? summary}`)
    .join("\n");
  return cli.help(version, slashCommands);
}
