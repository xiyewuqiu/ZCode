import {
  GET_REPO_MAP_TOOL_NAME,
  READ_SYMBOL_SLICE_TOOL_NAME,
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
      `- In a large or unfamiliar repository, call \`${GET_REPO_MAP_TOOL_NAME}\` for layout or \`${SEARCH_SYMBOLS_TOOL_NAME}\` to locate definitions before broad Grep/Read.`,
    );
  } else if (hasRepoMap) {
    lines.push(
      `- In a large or unfamiliar repository, call \`${GET_REPO_MAP_TOOL_NAME}\` for layout before broad Grep/Read.`,
    );
  } else {
    lines.push(
      `- In a large or unfamiliar repository, call \`${SEARCH_SYMBOLS_TOOL_NAME}\` to locate definitions before broad Grep/Read.`,
    );
  }

  if (tools.has(TRACE_REFERENCES_TOOL_NAME)) {
    lines.push(
      `- Use \`${TRACE_REFERENCES_TOOL_NAME}\` to find call sites of a symbol instead of grepping the whole repository.`,
    );
  }
  if (tools.has(READ_SYMBOL_SLICE_TOOL_NAME)) {
    lines.push(
      `- Use \`${READ_SYMBOL_SLICE_TOOL_NAME}\` with a symbol's exact line range; do not read a whole file when a slice is enough.`,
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
