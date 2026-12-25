/**
 * 创建项目弹窗的两块 Tier 2 UI：
 *
 * 1. `ProjectInsightsStrip`：只读仓库画像的一行紧凑展示（语言前 3、文件数、Git 分支、包管理器、
 *    截断说明），外加静态提示「大型仓库（> 1 万文件）建议启用索引」。事实来自 Host 的
 *    `inspectProjectRoots`，这里不做任何探测、不扫描目录。
 * 2. `ProjectIndexOnCreateToggle`：创建后是否启用代码索引；只渲染 UI，写开关由 ProjectEditor 在
 *    保存成功后 fire-and-forget 完成，失败不影响创建。
 *
 * 抽成独立文件是为了让 ProjectEditor 保持在文件行数上限内，也让这两块纯展示逻辑可以单独读。
 */
import {
  TID_VIRTUAL_PROJECT_INDEX_ON_CREATE,
  TID_VIRTUAL_PROJECT_INSIGHTS,
} from "@zcode/shared/test-ids";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ProjectInsightsView } from "./projectInspectInsights.js";

/** 一行画像；`view` 为 null 时组件不渲染（旧对端、读取失败、空仓库）。 */
export function ProjectInsightsStrip({ view }: { view: ProjectInsightsView | null }) {
  const { intl } = useZCodeIntl();
  if (!view) return null;
  const languageText = [
    ...view.languages.map((language) => `${language.label} ${language.files}`),
    ...(view.moreLanguageCount > 0
      ? [intl.formatMessage({ id: "project.insights.moreLanguages" }, { count: view.moreLanguageCount })]
      : []),
  ].join(" · ");
  return (
    <div
      data-testid={TID_VIRTUAL_PROJECT_INSIGHTS}
      data-file-count={view.fileCount}
      data-truncated={view.truncated ? "true" : "false"}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-surface/60 px-3 py-2 text-ui-xs text-foreground-subtle"
    >
      {view.languages.length > 0 ? (
        <span data-role="languages">
          {intl.formatMessage({ id: "project.insights.languages" }, { languages: languageText })}
        </span>
      ) : null}
      <span data-role="files">
        {intl.formatMessage({ id: "project.insights.files" }, { count: view.fileCount })}
      </span>
      {view.gitBranch ? (
        <span data-role="git">
          {intl.formatMessage({ id: "project.insights.git" }, { branch: view.gitBranch })}
        </span>
      ) : null}
      {view.packageManager ? (
        <span data-role="package-manager">
          {intl.formatMessage(
            { id: "project.insights.packageManager" },
            { manager: view.packageManager },
          )}
        </span>
      ) : null}
      {view.truncated ? (
        <span data-role="truncated" className="text-warning">
          {intl.formatMessage({ id: "project.insights.truncated" })}
        </span>
      ) : null}
      {/* 静态提示：只在大仓库/截断时改用警示色，绝不因为命中就自动勾选或自动启用。 */}
      <span data-role="index-hint" className={view.recommendIndex ? "text-warning" : undefined}>
        {intl.formatMessage({ id: "project.insights.indexHint" })}
      </span>
    </div>
  );
}

/** 「创建后启用代码索引」复选框；只在创建模式且本机设备时由调用方渲染。 */
export function ProjectIndexOnCreateToggle({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  onChange(checked: boolean): void;
}) {
  const { intl } = useZCodeIntl();
  return (
    <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded-lg border border-border px-3 py-2">
      <Checkbox
        className="mt-0.5"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onChange(next === true)}
        aria-label={intl.formatMessage({ id: "project.indexOnCreate" })}
        data-testid={TID_VIRTUAL_PROJECT_INDEX_ON_CREATE}
      />
      <span className="flex min-w-0 flex-col gap-0.5 text-ui-sm">
        <span className="text-foreground">
          {intl.formatMessage({ id: "project.indexOnCreate" })}
        </span>
        <span className="text-ui-xs text-foreground-subtle">
          {intl.formatMessage({ id: "project.indexOnCreateHint" })}
        </span>
      </span>
    </label>
  );
}
