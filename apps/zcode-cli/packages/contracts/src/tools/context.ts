// ============================================================
// Context Tools - symbol search / references / slices / repo map / lineage
// ============================================================
// 五个工具都只读工作区、不写入；路径统一使用 workspace 相对路径（POSIX），
// 行号统一 1-based 闭区间，与 @zcode/context-engine 的契约一致。

import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const SEARCH_SYMBOLS_TOOL_NAME = "search_symbols";
export const TRACE_REFERENCES_TOOL_NAME = "trace_references";
export const READ_SYMBOL_SLICE_TOOL_NAME = "read_symbol_slice";
export const GET_REPO_MAP_TOOL_NAME = "get_repo_map";
export const SEARCH_GIT_LINEAGE_TOOL_NAME = "search_git_lineage";

/** 与 @zcode/context-engine 的 ContextSymbolKind 保持字面一致。 */
export const ContextSymbolKindSchema = z.enum([
  "class",
  "function",
  "method",
  "interface",
  "type",
  "enum",
  "variable",
  "import",
  "export",
]);

export type ContextSymbolKindName = z.infer<typeof ContextSymbolKindSchema>;

// -----------------------------------------------
// search_symbols
// -----------------------------------------------

export const SearchSymbolsInputSchema = z.object({
  query: z
    .string()
    .min(1)
    .describe(
      "Symbol name or search terms to locate in the indexed workspace, for example a function, class, or method name.",
    ),
  limit: z
    .number()
    .int()
    .positive()
    .max(50)
    .optional()
    .describe("Maximum number of hits to return. Defaults to 10, maximum 50."),
  focus_files: z
    .array(z.string().min(1))
    .max(20)
    .optional()
    .describe(
      "Optional workspace-relative paths or directories to rank ahead of other results, for example the file you are already editing.",
    ),
});

export type SearchSymbolsInput = z.infer<typeof SearchSymbolsInputSchema>;
export const SearchSymbolsInputJsonSchema = toToolJsonSchema(SearchSymbolsInputSchema);

export const ContextSymbolHitSchema = z
  .object({
    file_path: z.string(),
    symbol: z.string().optional(),
    kind: ContextSymbolKindSchema.optional(),
    start_line: z.number().int().positive(),
    end_line: z.number().int().positive(),
    signature: z.string().optional(),
    snippet: z.string(),
  })
  .strict();

export type ContextSymbolHit = z.infer<typeof ContextSymbolHitSchema>;

export const SearchSymbolsOutputSchema = z
  .object({
    query: z.string(),
    hits: z.array(ContextSymbolHitSchema),
    total: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();

export type SearchSymbolsOutput = z.infer<typeof SearchSymbolsOutputSchema>;
export const SearchSymbolsOutputJsonSchema = toToolJsonSchema(SearchSymbolsOutputSchema);

// -----------------------------------------------
// trace_references
// -----------------------------------------------

export const TraceReferencesInputSchema = z.object({
  symbol: z
    .string()
    .min(1)
    .describe("Symbol name to trace, for example a function or method name."),
  file_path: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional workspace-relative file that contains the symbol; its hits rank first and call sites are searched there first.",
    ),
  limit: z
    .number()
    .int()
    .positive()
    .max(10)
    .optional()
    .describe("Maximum number of candidate files to inspect. Defaults to 4, maximum 10."),
});

export type TraceReferencesInput = z.infer<typeof TraceReferencesInputSchema>;
export const TraceReferencesInputJsonSchema = toToolJsonSchema(TraceReferencesInputSchema);

export const TraceCallSiteSchema = z
  .object({
    file_path: z.string(),
    line: z.number().int().positive(),
    text: z.string(),
  })
  .strict();

export type TraceCallSite = z.infer<typeof TraceCallSiteSchema>;

export const TraceReferencesOutputSchema = z
  .object({
    symbol: z.string(),
    hits: z.array(ContextSymbolHitSchema),
    call_sites: z.array(TraceCallSiteSchema),
    files_scanned: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();

export type TraceReferencesOutput = z.infer<typeof TraceReferencesOutputSchema>;
export const TraceReferencesOutputJsonSchema = toToolJsonSchema(TraceReferencesOutputSchema);

// -----------------------------------------------
// read_symbol_slice
// -----------------------------------------------

export const READ_SYMBOL_SLICE_MAX_LINES = 400;
export const READ_SYMBOL_SLICE_MAX_BYTES = 128 * 1024;

export const ReadSymbolSliceInputSchema = z.object({
  file_path: z
    .string()
    .min(1)
    .describe(
      "Workspace-relative or absolute path of a file inside the workspace, as returned by search_symbols or trace_references.",
    ),
  start_line: z
    .number()
    .int()
    .positive()
    .describe("First line to read, 1-based and inclusive."),
  end_line: z
    .number()
    .int()
    .positive()
    .describe("Last line to read, 1-based and inclusive. At most 400 lines per call."),
});

export type ReadSymbolSliceInput = z.infer<typeof ReadSymbolSliceInputSchema>;
export const ReadSymbolSliceInputJsonSchema = toToolJsonSchema(ReadSymbolSliceInputSchema);

export const ReadSymbolSliceOutputSchema = z
  .object({
    file_path: z.string(),
    start_line: z.number().int().positive(),
    end_line: z.number().int().positive(),
    total_lines: z.number().int().nonnegative(),
    line_count: z.number().int().nonnegative(),
    content: z.string(),
    truncated: z.boolean(),
  })
  .strict();

export type ReadSymbolSliceOutput = z.infer<typeof ReadSymbolSliceOutputSchema>;
export const ReadSymbolSliceOutputJsonSchema = toToolJsonSchema(ReadSymbolSliceOutputSchema);

// -----------------------------------------------
// get_repo_map
// -----------------------------------------------

export const GET_REPO_MAP_DEFAULT_BUDGET_TOKENS = 1_500;
export const GET_REPO_MAP_MAX_BUDGET_TOKENS = 4_000;

export const GetRepoMapInputSchema = z.object({
  focus_files: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe(
      "Optional workspace-relative paths or directories to rank higher in the map, for example files central to the current task.",
    ),
  budget_tokens: z
    .number()
    .int()
    .positive()
    .max(GET_REPO_MAP_MAX_BUDGET_TOKENS)
    .optional()
    .describe(
      `Approximate token budget for the map. Defaults to ${GET_REPO_MAP_DEFAULT_BUDGET_TOKENS}, maximum ${GET_REPO_MAP_MAX_BUDGET_TOKENS}.`,
    ),
});

export type GetRepoMapInput = z.infer<typeof GetRepoMapInputSchema>;
export const GetRepoMapInputJsonSchema = toToolJsonSchema(GetRepoMapInputSchema);

export const GetRepoMapOutputSchema = z
  .object({
    text: z.string(),
    file_count: z.number().int().nonnegative(),
    symbol_count: z.number().int().nonnegative(),
    budget_tokens: z.number().int().positive(),
  })
  .strict();

export type GetRepoMapOutput = z.infer<typeof GetRepoMapOutputSchema>;
export const GetRepoMapOutputJsonSchema = toToolJsonSchema(GetRepoMapOutputSchema);

// -----------------------------------------------
// search_git_lineage
// -----------------------------------------------

export const SEARCH_GIT_LINEAGE_DEFAULT_LIMIT = 5;
export const SEARCH_GIT_LINEAGE_MAX_LIMIT = 10;

export const SearchGitLineageInputSchema = z.object({
  query: z
    .string()
    .min(1)
    .describe(
      "Keywords or a short natural-language description of an architectural decision, bug-fix pattern, or module change to look up in the local Git history.",
    ),
  limit: z
    .number()
    .int()
    .positive()
    .max(SEARCH_GIT_LINEAGE_MAX_LIMIT)
    .optional()
    .describe(
      `Maximum number of commits to return. Defaults to ${SEARCH_GIT_LINEAGE_DEFAULT_LIMIT}, maximum ${SEARCH_GIT_LINEAGE_MAX_LIMIT}.`,
    ),
});

export type SearchGitLineageInput = z.infer<typeof SearchGitLineageInputSchema>;
export const SearchGitLineageInputJsonSchema = toToolJsonSchema(SearchGitLineageInputSchema);

/**
 * 单条历史提交摘要。字段与 @zcode/context-engine 的 ContextLineageCommitMatch 对齐，
 * 只暴露摘要（不暴露 diff 原文）；`relevance` 是本地词法得分，仅用于排序参考。
 */
export const ContextLineageHitSchema = z
  .object({
    sha: z.string(),
    short_sha: z.string(),
    subject: z.string(),
    intent: z.string(),
    summary: z.string(),
    modules: z.array(z.string()),
    files: z.array(z.string()),
    symbols: z.array(z.string()),
    edge_cases: z.array(z.string()),
    enriched: z.boolean(),
    relevance: z.number(),
  })
  .strict();

export type ContextLineageHit = z.infer<typeof ContextLineageHitSchema>;

export const SearchGitLineageOutputSchema = z
  .object({
    query: z.string(),
    hits: z.array(ContextLineageHitSchema),
    total: z.number().int().nonnegative(),
    indexed_commits: z.number().int().nonnegative(),
    indexing: z.boolean(),
    truncated: z.boolean(),
  })
  .strict();

export type SearchGitLineageOutput = z.infer<typeof SearchGitLineageOutputSchema>;
export const SearchGitLineageOutputJsonSchema = toToolJsonSchema(SearchGitLineageOutputSchema);
