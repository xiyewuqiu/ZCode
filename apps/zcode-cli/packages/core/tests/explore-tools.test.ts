import { describe, expect, it } from "vitest";
import {
  buildExploreAllowedTools,
  formatExploreAllowedToolsForAgentDescription,
} from "../src/subagent/explore-tools.js";

describe("Explore tool policy", () => {
  it("keeps direct and embedded-search Explore tool lists in sync with provider-visible text", () => {
    expect(buildExploreAllowedTools()).toEqual([
      "ToolSearch",
      "DeferredToolCall",
      "get_repo_map",
      "search_symbols",
      "trace_references",
      "read_symbol_slice",
      "search_git_lineage",
      "Bash",
      "Glob",
      "Grep",
      "Read",
      "WebFetch",
      "WebSearch",
      "TodoWrite",
    ]);
    expect(formatExploreAllowedToolsForAgentDescription()).toBe(
      "get_repo_map, search_symbols, trace_references, read_symbol_slice, search_git_lineage, Glob, Grep, Read, Bash, WebFetch, WebSearch, TodoWrite",
    );

    expect(buildExploreAllowedTools({ embeddedSearchEnabled: true })).toEqual([
      "ToolSearch",
      "DeferredToolCall",
      "get_repo_map",
      "search_symbols",
      "trace_references",
      "read_symbol_slice",
      "search_git_lineage",
      "Bash",
      "Read",
      "WebFetch",
      "WebSearch",
      "TodoWrite",
    ]);
    expect(formatExploreAllowedToolsForAgentDescription({ embeddedSearchEnabled: true })).toBe(
      "get_repo_map, search_symbols, trace_references, read_symbol_slice, search_git_lineage, Read, Bash, WebFetch, WebSearch, TodoWrite",
    );
  });
});
