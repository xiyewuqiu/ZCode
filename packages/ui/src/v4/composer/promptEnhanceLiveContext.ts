/**
 * 从当前 Composer 与对话状态提取有界实时上下文，供 Prompt Enhancer V2 做高置信锚定：
 * - `@path` 引用 + 附件路径 + 代码评论路径 -> focusFiles
 * - 最新代码评论片段 -> selection
 * - 最近对话窗口消息 -> recentMessages
 * - Git pane 仓库状态 -> gitSummary & 候选 diff 文件列表
 */
import type {
  GitFileChange,
  GitRefreshResult,
  PromptEnhanceRecentMessage,
  PromptEnhanceSelection,
} from "@zcode/shared";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { ChatComposerAttachment } from "@/lib/chatAttachments.js";
import {
  getCodeCommentWorkspaceKey,
  type CodeCommentComposerAttachment,
} from "@/lib/codeCommentContext.js";
import { normalizeWorkspaceRelativeFilePath } from "@/lib/markdownFileLink.js";
import { isAbsoluteFilePath } from "@/lib/path.js";
import type { GitPaneRepositoryState } from "@/hooks/useGitRepository.js";

const MAX_SUMMARY_CHARS = 4_000;
const MAX_FILES = 40;
const MAX_FOCUS_FILES = 12;
const MAX_RECENT_MESSAGES = 6;
const MAX_RECENT_MESSAGE_CHARS = 1_200;
const MAX_SELECTION_CHARS = 1_500;
// 保留 Windows 盘符；否则 @C:\repo\a.ts:12 会被截成一个名为 C 的焦点文件。
const MENTION_PATH_REGEX = /(?:^|\s)@((?:[a-zA-Z]:[\\/])?[^\s@:]+)(?::\d+(?:-\d+)?)?/gu;

export interface LiveComposerEnhanceContext {
  focusFiles?: string[];
  selection?: PromptEnhanceSelection;
  recentMessages?: PromptEnhanceRecentMessage[];
}

function* uncommittedChanges(
  state: GitPaneRepositoryState | GitRefreshResult,
): Iterable<GitFileChange> {
  if ("datasets" in state) {
    for (const source of ["staged", "unstaged"] as const) {
      for (const section of state.datasets[source]?.sections ?? []) yield* section.changes;
    }
  } else {
    yield* state.stagedChanges;
    yield* state.unstagedChanges;
  }
}

function isWorkspaceChange(workspacePath: string, change: GitFileChange): boolean {
  // Git 的重命名按新旧路径任一命中入选，实际目标可能已移到另一个工作区。不能只信相对路径标签。
  if (!workspacePath || !change.path || !change.workspaceRelativePath) return false;
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(workspacePath);
  const key = (path: string) => windows ? path.replaceAll("\\", "/").toLowerCase() : path;
  const root = key(workspacePath).replace(/\/+$/u, "");
  const rel = key(change.workspaceRelativePath);
  if (/[\r\n\\]/u.test(rel) || rel.split("/").some((part) => !part || part === "." || part === "..")) return false;
  return key(change.path) === `${root}/${rel}`;
}

export function buildUncommittedGitSummary(
  state: GitPaneRepositoryState | GitRefreshResult | null | undefined,
): string | undefined {
  if (!state || ("datasets" in state && (state.loading || state.error))) return undefined;
  const { summary } = state;
  if (!summary.isGitAvailable || !summary.isRepository) return undefined;

  // 非活动分屏按需取一次 refresh；与活动仓库共用预算，不能为取前 40 项展平整个仓库。
  // 干净仓库也有分支事实，不能因为变更列表为空而丢掉它。
  const branch = summary.branchName?.trim();
  const header = "# Uncommitted change summary";
  const lines = branch ? [`# Branch: ${branch}`] : [];
  let usedChars = header.length + (lines[0]?.length ?? 0) + lines.length;
  let count = 0;
  for (const change of uncommittedChanges(state)) {
    if (!isWorkspaceChange(summary.workspacePath, change)) continue;
    const entry = formatChange(change);
    if (usedChars + 1 + entry.length > MAX_SUMMARY_CHARS) break;
    lines.push(entry);
    usedChars += 1 + entry.length;
    if (++count === MAX_FILES) break;
  }
  if (count > 0) lines.unshift(header);
  return lines.length ? lines.join("\n").slice(0, MAX_SUMMARY_CHARS) : undefined;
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
        if (change.isUntracked || !isWorkspaceChange(summary.workspacePath, change)) continue;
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
  workspaceKey?: string;
  draft: string;
  attachments?: readonly ChatComposerAttachment[];
  codeComments?: readonly CodeCommentComposerAttachment[];
  snapshot?: ConversationSnapshot | null;
}): LiveComposerEnhanceContext {
  const focusSet = new Set<string>();
  const root = input.workspacePath.trim().replace(/\\/g, "/");
  const prefix = `${root.replace(/\/+$/u, "")}/`;
  const windowsRoot = /^(?:[a-z]:\/|\/\/)/iu.test(prefix);
  const workspaceKey = input.workspaceKey?.trim() || input.workspacePath;

  // 评论选区会直接成为引用证据，必须与焦点文件使用同一边界。远端 POSIX 路径不能按控制端折叠大小写。
  const relativeFile = (raw: string | undefined): string | null => {
    let path = raw?.trim().replace(/\\/g, "/");
    if (!path) return null;
    if (isAbsoluteFilePath(path)) {
      const inside = windowsRoot
        ? path.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
        : path.startsWith(prefix);
      if (!root || !inside) return null;
      path = path.slice(prefix.length);
    }
    const relative = normalizeWorkspaceRelativeFilePath(path);
    return relative && !/^[a-z]:/iu.test(relative) ? relative : null;
  };

  let selection: PromptEnhanceSelection | undefined;
  for (const comment of input.codeComments ?? []) {
    if (getCodeCommentWorkspaceKey(comment.workspacePath, comment.workspaceIdentity) !== workspaceKey) continue;
    const filePath = relativeFile(comment.sourcePath ?? comment.sourceTitle);
    if (!filePath) continue;
    if (focusSet.size < MAX_FOCUS_FILES) focusSet.add(filePath);
    if (!comment.selectedText.trim()) continue;
    const startLine = Math.max(1, Math.floor(comment.startLine));
    selection = {
      filePath,
      startLine,
      endLine: Math.max(startLine, Math.floor(comment.endLine)),
      text: comment.selectedText.slice(0, MAX_SELECTION_CHARS),
    };
  }
  for (const att of input.attachments ?? []) {
    if (focusSet.size >= MAX_FOCUS_FILES) break;
    const filePath = relativeFile(att.localPath);
    if (filePath) focusSet.add(filePath);
  }
  for (const match of input.draft.matchAll(MENTION_PATH_REGEX)) {
    if (focusSet.size >= MAX_FOCUS_FILES) break;
    const filePath = relativeFile(match[1]);
    if (filePath) focusSet.add(filePath);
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

function formatChange(change: GitFileChange): string {
  const counts =
    change.added > 0 || change.removed > 0 ? ` (+${change.added}/-${change.removed})` : "";
  return `[${change.section}] ${change.kind} ${change.workspaceRelativePath}${counts}`;
}
