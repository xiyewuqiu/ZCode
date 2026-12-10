/**
 * 从当前 Composer 与对话状态提取有界实时上下文，供 Prompt Enhancer V2 做高置信锚定：
 * - `@path` 引用 + 附件路径 + 代码评论路径 -> focusFiles
 * - 最新代码评论片段 -> selection
 * - 最近对话窗口消息 -> recentMessages
 * - Git pane 仓库状态 -> gitSummary & 候选 diff 文件列表
 */
import type {
  GitChangeSectionId,
  PromptEnhanceRecentMessage,
  PromptEnhanceSelection,
} from "@zcode/shared";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { ChatComposerAttachment } from "@/lib/chatAttachments.js";
import type { CodeCommentComposerAttachment } from "@/lib/codeCommentContext.js";
import type { GitPaneFileChange, GitPaneRepositoryState } from "@/hooks/useGitRepository.js";

const MAX_SUMMARY_CHARS = 4_000;
const MAX_FILES = 40;
const MAX_FOCUS_FILES = 12;
const MAX_RECENT_MESSAGES = 6;
const MAX_RECENT_MESSAGE_CHARS = 1_200;
const MAX_SELECTION_CHARS = 1_500;
const MENTION_PATH_REGEX = /(?:^|\s)@([^\s@:]+(?:\/[^\s@:]+)*)(?::\d+(?:-\d+)?)?/gu;

export interface LiveComposerEnhanceContext {
  focusFiles?: string[];
  selection?: PromptEnhanceSelection;
  recentMessages?: PromptEnhanceRecentMessage[];
}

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
    "# Uncommitted change summary",
    summary.branchName ? `# Branch: ${summary.branchName}` : null,
  ].filter((line): line is string => line !== null);
  return [...header, ...entries].join("\n");
}

export function pickTopChangedPathsForDiff(
  state: GitPaneRepositoryState | null | undefined,
  focusFiles: readonly string[] | undefined,
): Array<{ path: string; sourceId: "unstaged" | "staged" }> {
  if (!state || state.loading || state.error) return [];
  const { summary, datasets } = state;
  if (!summary.isGitAvailable || !summary.isRepository) return [];

  const focusSet = new Set((focusFiles ?? []).map((f) => f.replace(/\\/g, "/")));
  const candidates: Array<{
    path: string;
    workspaceRel: string;
    sourceId: "unstaged" | "staged";
  }> = [];
  for (const sourceId of ["unstaged", "staged"] as const) {
    for (const section of datasets[sourceId]?.sections ?? []) {
      for (const change of section.changes) {
        if (change.isUntracked) continue;
        candidates.push({
          path: change.path,
          workspaceRel: change.workspaceRelativePath,
          sourceId,
        });
      }
    }
  }
  candidates.sort((a, b) => {
    const af = focusSet.has(a.workspaceRel) ? 1 : 0;
    const bf = focusSet.has(b.workspaceRel) ? 1 : 0;
    return bf - af;
  });

  const seen = new Set<string>();
  const picked: Array<{ path: string; sourceId: "unstaged" | "staged" }> = [];
  for (const item of candidates) {
    const key = `${item.sourceId}:${item.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push({ path: item.path, sourceId: item.sourceId });
    if (picked.length >= 2) break;
  }
  return picked;
}

export function extractLiveComposerEnhanceContext(input: {
  workspacePath: string;
  draft: string;
  attachments?: readonly ChatComposerAttachment[];
  codeComments?: readonly CodeCommentComposerAttachment[];
  snapshot?: ConversationSnapshot | null;
}): LiveComposerEnhanceContext {
  const focusSet = new Set<string>();
  const normalizedRoot = input.workspacePath.trim().replace(/\\/g, "/").replace(/\/+$/u, "");

  const pushFocus = (raw: string | undefined): void => {
    if (!raw) return;
    let p = raw.trim().replace(/\\/g, "/");
    if (!p) return;
    if (normalizedRoot && p.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)) {
      p = p.slice(normalizedRoot.length + 1);
    }
    if (p && !p.startsWith("..") && !/^[a-zA-Z]:\//.test(p)) {
      focusSet.add(p);
    }
  };

  for (const comment of input.codeComments ?? []) {
    pushFocus(comment.sourcePath ?? comment.sourceTitle);
  }
  for (const att of input.attachments ?? []) {
    pushFocus(att.localPath);
  }
  for (const match of input.draft.matchAll(MENTION_PATH_REGEX)) {
    if (match[1]) pushFocus(match[1]);
  }

  let selection: PromptEnhanceSelection | undefined;
  const codeComments = input.codeComments ?? [];
  const latestComment = codeComments[codeComments.length - 1];
  if (latestComment) {
    const selPath = (latestComment.sourcePath ?? latestComment.sourceTitle)
      .trim()
      .replace(/\\/g, "/");
    const relSelPath =
      normalizedRoot && selPath.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)
        ? selPath.slice(normalizedRoot.length + 1)
        : selPath;
    if (relSelPath && latestComment.selectedText.trim()) {
      selection = {
        filePath: relSelPath,
        startLine: Math.max(1, Math.floor(latestComment.startLine)),
        endLine: Math.max(
          Math.max(1, Math.floor(latestComment.startLine)),
          Math.floor(latestComment.endLine),
        ),
        text: latestComment.selectedText.slice(0, MAX_SELECTION_CHARS),
      };
    }
  }

  const recentMessages: PromptEnhanceRecentMessage[] = [];
  const rows = input.snapshot?.rows.window ?? [];
  for (let i = rows.length - 1; i >= 0 && recentMessages.length < MAX_RECENT_MESSAGES; i -= 1) {
    const row = rows[i];
    if (!row) continue;
    if (row.kind === "userInput" && row.text.trim()) {
      recentMessages.unshift({
        role: "user",
        text: row.text.trim().slice(0, MAX_RECENT_MESSAGE_CHARS),
      });
    } else if (row.kind === "assistantText" && row.text.trim()) {
      recentMessages.unshift({
        role: "assistant",
        text: row.text.trim().slice(0, MAX_RECENT_MESSAGE_CHARS),
      });
    }
  }

  const focusFiles = [...focusSet].slice(0, MAX_FOCUS_FILES);
  return {
    ...(focusFiles.length > 0 ? { focusFiles } : {}),
    ...(selection ? { selection } : {}),
    ...(recentMessages.length > 0 ? { recentMessages } : {}),
  };
}

function formatChange(sectionId: GitChangeSectionId, change: GitPaneFileChange): string {
  const counts =
    change.added > 0 || change.removed > 0 ? ` (+${change.added}/-${change.removed})` : "";
  return `[${sectionId}] ${change.kind} ${change.workspaceRelativePath}${counts}`;
}
