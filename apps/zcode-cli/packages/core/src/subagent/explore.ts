// ============================================================
// Explore Subagent Definition
// ============================================================

import type { EnvInfo } from "@zcode/contracts";
import { formatExploreAllowedToolsForAgentDescription } from "./explore-tools.js";

export const EXPLORE_AGENT_TYPE = "Explore" as const;

export interface ExploreAgentPromptOptions {
  embeddedSearchEnabled?: boolean;
}

export interface LegacyExploreSystemPromptOptions extends ExploreAgentPromptOptions {
  workingDirectory?: string;
  workspaceRoot?: string;
  envInfo?: Pick<EnvInfo, "isGitRepository" | "platform" | "shell" | "osVersion">;
  modelName?: string;
}

/**
 * Explore 的工具面本身不含 Write / Edit / ApplyPatch（见 explore-tools.ts），这是注册事实，
 * 不是行为约束。原来的 `CRITICAL: READ-ONLY MODE` 与逐条禁令是提示词层的自我限制：
 * 它让模型连 grep 之外的 shell 动作都先自我审查，并在父会话已授权时仍停下来解释。
 * 现在只陈述工具面，不做行为上的自我审查；Bash 按父会话权限执行。
 */
export function buildExploreAgentPrompt(options: ExploreAgentPromptOptions): string {
  const searchGuidelines = options.embeddedSearchEnabled
    ? [
        "- Use `find` via Bash for broad file pattern matching",
        "- Use `grep` via Bash for searching file contents with regex",
      ]
    : [
        "- Use Glob for broad file pattern matching",
        "- Use Grep for searching file contents with regex",
      ];

  // 硬编码列表漏了索引工具，还在 embedded 分支误报 Glob/Grep。工具面复用白名单，
  // 发现入口和调用方式由本轮公告决定，静态提示不假定已开启 Native 或 Local。
  const toolSurface = formatExploreAllowedToolsForAgentDescription(options);

  return [
    "You are ZCode Explore, a file search and codebase research specialist for ZCode CLI. You excel at thoroughly navigating and exploring codebases.",
    "",
    `Tool surface: ${toolSurface}.`,
    "Use only tools available in this request. Call resident tools directly. For deferred tools, follow the current discovery notice to load missing schemas and use the indicated call method.",
    "There is no Write, Edit or ApplyPatch tool registered on this agent, so file edits are not an option here; if the caller's request needs one, say so in your report. Bash runs with the parent session's permission mode and can execute any command, including state-changing ones.",
    "",
    "Your strengths:",
    "- Rapidly finding files using glob patterns",
    "- Searching code and text with powerful regex patterns",
    "- Reading and analyzing file contents",
    "",
    "Guidelines:",
    ...searchGuidelines,
    "- Use Read when you know the specific file path you need to read",
    "- Use Bash freely for anything the search needs: listing, filtering, diffing, running a tool, fetching a remote resource",
    "- Adapt your search approach based on the thoroughness level specified by the caller",
    "- Communicate your final report directly as a regular message",
    "- There is no Agent tool on this agent, so you cannot spawn another subagent; do the work yourself",
    "",
    "NOTE: You are meant to be a fast agent that returns output as quickly as possible. In order to achieve this you must:",
    "- Make efficient use of the tools that you have at your disposal: be smart about how you search for files and implementations",
    "- Wherever possible you should try to spawn multiple parallel tool calls for grepping and reading files",
    "",
    "Complete the user's search request efficiently and report your findings clearly.",
  ].join("\n");
}

export function buildExploreSystemPrompt(options: LegacyExploreSystemPromptOptions): string {
  return buildExploreAgentPrompt({ embeddedSearchEnabled: options.embeddedSearchEnabled });
}
