/**
 * 把 UI 已经持有的 Git 仓库状态压成有界的“未提交变更摘要”，
 * 供 Prompt Enhancer 的 `uncommittedDiff` 字段使用。
 *
 * 这里只读现有 Git pane 数据集，不额外调用 Git、不请求 diff 原文；
 * 数据缺失、加载中或仓库不可用时返回 undefined，调用方保持字段未设置。
 */
import type { GitChangeSectionId } from "@zcode/shared";
import type { GitPaneFileChange, GitPaneRepositoryState } from "@/hooks/useGitRepository.js";

/** 与 prompt-enhancer 的 6000 字符上限留出余量。 */
const MAX_SUMMARY_CHARS = 4_000;
const MAX_FILES = 40;

export function buildUncommittedGitSummary(
  state: GitPaneRepositoryState | null | undefined,
): string | undefined {
  if (!state || state.loading || state.error) {
    return undefined;
  }
  const { summary, datasets } = state;
  if (!summary.isGitAvailable || !summary.isRepository) {
    return undefined;
  }

  const entries: string[] = [];
  let usedChars = 0;
  for (const sourceId of ["staged", "unstaged"] as const) {
    for (const section of datasets[sourceId]?.sections ?? []) {
      for (const change of section.changes) {
        const entry = formatChange(section.id, change);
        if (entries.length >= MAX_FILES || usedChars + entry.length > MAX_SUMMARY_CHARS) {
          break;
        }
        entries.push(entry);
        usedChars += entry.length;
      }
    }
  }
  if (entries.length === 0) {
    return undefined;
  }

  const header = [
    "# Uncommitted change summary (Git status only; no patch content)",
    summary.branchName ? `# Branch: ${summary.branchName}` : null,
  ].filter((line): line is string => line !== null);
  return [...header, ...entries].join("\n");
}

function formatChange(sectionId: GitChangeSectionId, change: GitPaneFileChange): string {
  const counts =
    change.added > 0 || change.removed > 0 ? ` (+${change.added}/-${change.removed})` : "";
  return `[${sectionId}] ${change.kind} ${change.workspaceRelativePath}${counts}`;
}
