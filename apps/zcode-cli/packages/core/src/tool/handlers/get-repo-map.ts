// ============================================================
// get_repo_map Tool Handler
// ============================================================
// 输出按 token 预算裁剪的仓库符号地图；默认 1500 tokens，上限 4000。

import {
  GET_REPO_MAP_DEFAULT_BUDGET_TOKENS,
  GET_REPO_MAP_MAX_BUDGET_TOKENS,
  GET_REPO_MAP_TOOL_NAME,
  GetRepoMapInputJsonSchema,
  GetRepoMapInputSchema,
  GetRepoMapOutputJsonSchema,
  GetRepoMapOutputSchema,
  type GetRepoMapInput,
  type GetRepoMapOutput,
  type ModelMessageContent,
} from "@zcode/contracts";
import type { ContextEngine } from "@zcode/context-engine";
import { getContextEngine } from "../../context-engine/index.js";
import type { ToolEntry, ToolHandler } from "../types.js";
import { CONTEXT_TOOL_FAILURE_CODE, contextToolFailure } from "./context-common.js";

const GET_REPO_MAP_TIMEOUT_MS = 120_000;
const GET_REPO_MAP_MODEL_BYTES = 64_000;

const GET_REPO_MAP_DESCRIPTION = [
  "Returns a compact map of the indexed workspace: files with their top symbols and signatures.",
  "",
  "- Use this first in a large or unfamiliar repository to see the layout before broad Grep/Read calls.",
  "- `focus_files` ranks paths central to the current task higher in the map.",
  "- The map is budgeted (default 1500 tokens, maximum 4000) and may omit lower-ranked files; follow up with search_symbols for a specific name.",
].join("\n");

export const getRepoMapHandler: ToolHandler = async (input, context) => {
  context.abortSignal.throwIfAborted();

  let parsed: GetRepoMapInput;
  try {
    parsed = GetRepoMapInputSchema.parse(input);
  } catch (error) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.INVALID_INPUT,
      "context_tool_invalid_input",
      `Invalid input for ${GET_REPO_MAP_TOOL_NAME}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const budgetTokens = Math.min(
    GET_REPO_MAP_MAX_BUDGET_TOKENS,
    Math.max(100, parsed.budget_tokens ?? GET_REPO_MAP_DEFAULT_BUDGET_TOKENS),
  );

  let engine: ContextEngine;
  try {
    engine = getContextEngine(context);
  } catch (error) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.ENGINE_UNAVAILABLE,
      "context_tool_engine_unavailable",
      `${GET_REPO_MAP_TOOL_NAME} could not start the workspace index: ${error instanceof Error ? error.message : String(error)}. Use Glob/Read for this turn.`,
    );
  }

  try {
    const result = await engine.getRepoSymbolMap({
      workspacePath: context.workspaceRoot,
      ...(parsed.focus_files && parsed.focus_files.length > 0
        ? { focusFiles: parsed.focus_files }
        : {}),
      budgetTokens,
    });
    context.abortSignal.throwIfAborted();

    return {
      text: result.text,
      file_count: result.fileCount,
      symbol_count: result.symbolCount,
      budget_tokens: budgetTokens,
    } satisfies GetRepoMapOutput;
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.ENGINE_UNAVAILABLE,
      "context_tool_engine_unavailable",
      `${GET_REPO_MAP_TOOL_NAME} failed to build the repository map: ${error instanceof Error ? error.message : String(error)}. Use Glob/Read for this turn.`,
    );
  }
};

function formatGetRepoMapModelContent(output: unknown): ModelMessageContent {
  const parsed = GetRepoMapOutputSchema.safeParse(output);
  if (!parsed.success) {
    return `${GET_REPO_MAP_TOOL_NAME} returned an invalid result.`;
  }
  const result = parsed.data;
  if (result.text.length === 0) {
    return `<repo_map files="0" symbols="0">\nNo indexed symbols were found. The workspace may be empty, ignored, or still indexing; try again or use Glob/Read.\n</repo_map>`;
  }
  return [
    `<repo_map files="${result.file_count}" symbols="${result.symbol_count}" budget_tokens="${result.budget_tokens}">`,
    result.text,
    "</repo_map>",
  ].join("\n");
}

export const getRepoMapToolEntry: ToolEntry = {
  capability: "Return a compact, token-budgeted symbol map of the indexed workspace",
  metadata: {
    name: GET_REPO_MAP_TOOL_NAME,
    description: GET_REPO_MAP_DESCRIPTION,
    allowedInPlanMode: true,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: GET_REPO_MAP_TIMEOUT_MS,
    maxOutputBytes: GET_REPO_MAP_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    // 修复原因（2026-12-22）：检索五件套此前漏写 shouldDefer，被当成常驻工具（实测 5,643
    // wire 字符，约占 Local 常驻面 19%）。spec 19-tool-search.md 的权威口径是「其余已注册内置
    // 工具统一声明 shouldDefer: true」，它们属于延迟加载收益最大的检索类，必须 defer。
    shouldDefer: true,
  },
  handler: getRepoMapHandler,
  inputSchema: GetRepoMapInputJsonSchema,
  outputSchema: GetRepoMapOutputJsonSchema,
  runtimeInputSchema: GetRepoMapInputSchema,
  runtimeOutputSchema: GetRepoMapOutputSchema,
  formatModelContent: formatGetRepoMapModelContent,
  permission: {
    permission: "read",
    reason: "get_repo_map only reads the workspace symbol index",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: GET_REPO_MAP_MODEL_BYTES,
    maxModelBytes: GET_REPO_MAP_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: GET_REPO_MAP_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    kind: "timed",
    defaultMs: GET_REPO_MAP_TIMEOUT_MS,
    maxMs: GET_REPO_MAP_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "get_repo_map was cancelled before the map was returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
