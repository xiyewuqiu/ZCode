import {
  GET_REPO_MAP_TOOL_NAME,
  READ_SYMBOL_SLICE_TOOL_NAME,
  SEARCH_GIT_LINEAGE_TOOL_NAME,
  SEARCH_SYMBOLS_TOOL_NAME,
  TRACE_REFERENCES_TOOL_NAME,
} from "@zcode/contracts";
import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";

const MAX_SECTION_LINES = 8;

/**
 * 大仓库导航指导：只在当前工具面确实提供索引工具时出现，
 * 避免把模型指向本会话不可用的工具。段落保持短小，不绑定具体模型。
 */
export function buildRepoNavigationSection(toolNames: readonly string[]): ContextSection | null {
  const tools = new Set(toolNames);
  const hasRepoMap = tools.has(GET_REPO_MAP_TOOL_NAME);
  const hasSearchSymbols = tools.has(SEARCH_SYMBOLS_TOOL_NAME);
  if (!hasRepoMap && !hasSearchSymbols) {
    return null;
  }

  const lines = ["# Repository navigation"];
  if (hasRepoMap && hasSearchSymbols) {
    lines.push(
      `- Start by locating definitions and line ranges: \`${GET_REPO_MAP_TOOL_NAME}\` for repository layout or \`${SEARCH_SYMBOLS_TOOL_NAME}\` for an exact symbol, before broad Grep/Read.`,
    );
  } else if (hasRepoMap) {
    lines.push(
      `- Start by locating definitions and line ranges: call \`${GET_REPO_MAP_TOOL_NAME}\` for layout before broad Grep/Read.`,
    );
  } else {
    lines.push(
      `- Start by locating definitions and line ranges: call \`${SEARCH_SYMBOLS_TOOL_NAME}\` for an exact symbol before broad Grep/Read.`,
    );
  }

  if (tools.has(TRACE_REFERENCES_TOOL_NAME)) {
    lines.push(
      `- Before modifying a shared interface, use \`${TRACE_REFERENCES_TOOL_NAME}\` to inspect callers/callees instead of grepping the whole repository.`,
    );
  }
  if (tools.has(READ_SYMBOL_SLICE_TOOL_NAME)) {
    lines.push(
      `- Read targeted ranges with \`${READ_SYMBOL_SLICE_TOOL_NAME}\` using the symbol's exact line range; do not dump entire large files.`,
    );
  }
  if (tools.has(SEARCH_GIT_LINEAGE_TOOL_NAME)) {
    lines.push(
      `- For past architectural decisions or bug-fix patterns, use \`${SEARCH_GIT_LINEAGE_TOOL_NAME}\`; treat results as history, not current code facts.`,
    );
  }
  lines.push("- These tools report workspace-relative paths and 1-based inclusive line ranges.");

  const content = lines.slice(0, MAX_SECTION_LINES).join("\n");
  return {
    name: "Repository Navigation",
    source: "repo_navigation",
    injectionTarget: "system",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
