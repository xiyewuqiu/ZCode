import type { AutomationScheduledTemplateIconName } from "@/settings/AutomationScheduledTemplateIcon.js";

export interface AutomationTemplateLocalizedText {
  cn?: string;
  en?: string;
}

export interface ScheduledAutomationTemplate {
  id: string;
  icon: AutomationScheduledTemplateIconName;
  title: AutomationTemplateLocalizedText;
  description: AutomationTemplateLocalizedText;
  prompt: AutomationTemplateLocalizedText;
  cronExpr: string;
}

export const LOCAL_SCHEDULED_AUTOMATION_TEMPLATES: readonly ScheduledAutomationTemplate[] = [
  {
    id: "morning-standup-git-summary",
    icon: "target",
    title: {
      cn: "每日 Git 变更晨报",
      en: "Morning Git Standup Summary",
    },
    description: {
      cn: "汇总过去 24 小时分支提交、未合并改动与待跟进事项。",
      en: "Summarize recent commits, open diffs, and follow-ups from the past 24 hours.",
    },
    prompt: {
      cn: "检查当前仓库过去 24 小时的 git log、未提交变更和主要分支状态，整理一份简明晨报，列出已完成内容、风险项与今日建议。",
      en: "Inspect git commits from the last 24 hours, uncommitted changes, and branch status in this repo, then summarize progress, risks, and next steps.",
    },
    cronExpr: "0 9 * * 1-5",
  },
  {
    id: "daily-ci-risk-check",
    icon: "activity",
    title: {
      cn: "构建与测试巡检",
      en: "Build & Test Health Check",
    },
    description: {
      cn: "定期跑类型检查与核心测试，及时暴露回归问题。",
      en: "Run project checks and tests on schedule to catch regressions early.",
    },
    prompt: {
      cn: "检查项目最近改动对应的 typecheck 与测试状态，定位失败或不稳定用例并给出修复建议。",
      en: "Run the project's typecheck and relevant test suites for recent changes, and report any failures or flaky behavior.",
    },
    cronExpr: "0 18 * * 1-5",
  },
  {
    id: "weekly-tech-debt-scan",
    icon: "list",
    title: {
      cn: "每周代码卫生巡检",
      en: "Weekly Code Health Scan",
    },
    description: {
      cn: "排查新增 TODO、死代码与过期依赖，保持仓库整洁。",
      en: "Scan for stale TODOs, dead exports, and technical debt once a week.",
    },
    prompt: {
      cn: "扫描最近修改目录下的 TODO/FIXME、未使用的导出和明显复杂度问题，输出按优先级排序的清理清单。",
      en: "Scan recently modified modules for stale TODOs, unused exports, and maintainability issues, then output a prioritized cleanup list.",
    },
    cronExpr: "0 10 * * 1",
  },
  {
    id: "weekly-release-notes",
    icon: "file",
    title: {
      cn: "每周版本日志草稿",
      en: "Weekly Changelog Draft",
    },
    description: {
      cn: "根据本周提交记录生成结构化的更新日志草稿。",
      en: "Draft structured release notes from the past week of commits.",
    },
    prompt: {
      cn: "基于当前仓库最近 7 天的提交历史，按新增功能、缺陷修复与工程优化分类生成发布说明草稿。",
      en: "Generate a structured changelog draft from the last 7 days of git history grouped by features, fixes, and improvements.",
    },
    cronExpr: "0 17 * * 5",
  },
];

export function resolveAutomationTemplateText(
  text: AutomationTemplateLocalizedText,
  locale?: string,
): string {
  const isChinese = locale?.startsWith("zh") ?? false;
  const primary = isChinese ? text.cn : text.en;
  const fallback = isChinese ? text.en : text.cn;
  return primary?.trim() || fallback?.trim() || "";
}

export function materializeScheduledTemplateDraft(
  template: ScheduledAutomationTemplate,
  locale: string,
): { templateId: string; title: string; cronExpr: string; prompt: string } {
  return {
    templateId: template.id,
    title: resolveAutomationTemplateText(template.title, locale),
    cronExpr: template.cronExpr,
    prompt: resolveAutomationTemplateText(template.prompt, locale),
  };
}
