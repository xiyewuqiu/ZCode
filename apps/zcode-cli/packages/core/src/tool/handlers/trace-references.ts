// ============================================================
// trace_references Tool Handler
// ============================================================
// 先用 context-engine 找出符号定义和候选文件，再只在这些候选文件里
// 做有界的词法扫描；不遍历整个仓库。

import {
  TRACE_REFERENCES_TOOL_NAME,
  TraceReferencesInputJsonSchema,
  TraceReferencesInputSchema,
  TraceReferencesOutputJsonSchema,
  TraceReferencesOutputSchema,
  type ContextSymbolHit,
  type ModelMessageContent,
  type TraceCallSite,
  type TraceReferencesInput,
  type TraceReferencesOutput,
} from "@zcode/contracts";
import type { ContextEngine } from "@zcode/context-engine";
import { getContextEngine } from "../../context-engine/index.js";
import type { ToolEntry, ToolHandler } from "../types.js";
import {
  CONTEXT_TOOL_FAILURE_CODE,
  contextToolFailure,
  isToolHandlerFailureValue,
  isSafeWorkspaceRelativePath,
  readWorkspaceText,
  resolveWorkspaceFile,
  toContextSymbolHit,
  toWorkspaceAbsolutePath,
  truncateText,
} from "./context-common.js";

const TRACE_REFERENCES_TIMEOUT_MS = 120_000;
const TRACE_REFERENCES_MODEL_BYTES = 80_000;
const TRACE_REFERENCES_DEFAULT_FILES = 4;
const TRACE_REFERENCES_MAX_FILES = 10;
const TRACE_REFERENCES_MAX_FILE_BYTES = 512 * 1024;
const TRACE_REFERENCES_MAX_CALL_SITES = 40;
const TRACE_REFERENCES_MAX_CALL_SITES_PER_FILE = 15;
const TRACE_REFERENCES_MAX_LINE_CHARS = 400;

const TRACE_REFERENCES_DESCRIPTION = [
  "Traces where a symbol is defined and called in the indexed workspace.",
  "",
  "- First uses the symbol index to find the strongest definition/file hits, then scans only those candidate files for lexical call sites.",
  "- Pass `file_path` when you already know the file that contains the symbol; it is ranked first.",
  "- Hits use 1-based inclusive line ranges; pass them to read_symbol_slice, extending `end_line` if the symbol continues.",
  "- This does not scan the whole repository. If the engine has no hits, provide `file_path` or fall back to Grep.",
].join("\n");

interface TraceCandidate {
  filePath: string;
  absolutePath: string;
}

export const traceReferencesHandler: ToolHandler = async (input, context) => {
  context.abortSignal.throwIfAborted();

  let parsed: TraceReferencesInput;
  try {
    parsed = TraceReferencesInputSchema.parse(input);
  } catch (error) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.INVALID_INPUT,
      "context_tool_invalid_input",
      `Invalid input for ${TRACE_REFERENCES_TOOL_NAME}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let focusFilePath: string | undefined;
  if (parsed.file_path !== undefined) {
    const resolved = resolveWorkspaceFile(parsed.file_path, context);
    if (isToolHandlerFailureValue(resolved)) {
      return resolved;
    }
    focusFilePath = resolved.relativePath;
  }

  let engine: ContextEngine;
  try {
    engine = getContextEngine(context);
  } catch (error) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.ENGINE_UNAVAILABLE,
      "context_tool_engine_unavailable",
      `${TRACE_REFERENCES_TOOL_NAME} could not start the workspace index: ${error instanceof Error ? error.message : String(error)}. Use Grep/Read for this turn.`,
    );
  }

  const fileLimit = Math.min(
    TRACE_REFERENCES_MAX_FILES,
    Math.max(1, parsed.limit ?? TRACE_REFERENCES_DEFAULT_FILES),
  );

  let hits: ContextSymbolHit[] = [];
  let engineTotal = 0;
  try {
    const result = await engine.queryContext({
      workspacePath: context.workspaceRoot,
      query: parsed.symbol,
      ...(focusFilePath ? { focusFiles: [focusFilePath] } : {}),
      limit: Math.min(50, Math.max(10, fileLimit * 2)),
    });
    context.abortSignal.throwIfAborted();
    engineTotal = result.total;
    hits = result.items
      .map((item) => toContextSymbolHit(item))
      .filter((hit): hit is ContextSymbolHit => hit !== undefined);
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.ENGINE_UNAVAILABLE,
      "context_tool_engine_unavailable",
      `${TRACE_REFERENCES_TOOL_NAME} failed to query the workspace index: ${error instanceof Error ? error.message : String(error)}. Use Grep/Read for this turn.`,
    );
  }

  const candidates = collectTraceCandidates(context.workspaceRoot, focusFilePath, hits, fileLimit);
  if (candidates.length === 0) {
    return {
      symbol: parsed.symbol,
      hits,
      call_sites: [],
      files_scanned: 0,
      truncated: engineTotal > hits.length,
    } satisfies TraceReferencesOutput;
  }

  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) {
    return contextToolFailure(
      CONTEXT_TOOL_FAILURE_CODE.FILE_READ_FAILED,
      "context_tool_file_read_failed",
      `${TRACE_REFERENCES_TOOL_NAME} needs a file-system adapter to inspect candidate files.`,
    );
  }

  const definitionStarts = new Set(hits.map((hit) => `${hit.file_path}:${hit.start_line}`));
  const callSites: TraceCallSite[] = [];
  let filesScanned = 0;
  let truncated = engineTotal > hits.length;

  for (const candidate of candidates) {
    context.abortSignal.throwIfAborted();
    if (callSites.length >= TRACE_REFERENCES_MAX_CALL_SITES) {
      truncated = true;
      break;
    }

    const read = await readWorkspaceText(
      fileSystemPort,
      candidate.absolutePath,
      context,
      TRACE_REFERENCES_MAX_FILE_BYTES,
    );
    if (isToolHandlerFailureValue(read)) {
      // 候选文件读不到（过大、权限、临时 IO）不终止整个查询；其他候选仍有价值。
      truncated = true;
      continue;
    }
    filesScanned += 1;
    if (read.truncated) {
      truncated = true;
    }

    const fileSites = findCallSites({
      symbol: parsed.symbol,
      filePath: candidate.filePath,
      content: read.content,
      definitionStarts,
    });
    if (fileSites.length >= TRACE_REFERENCES_MAX_CALL_SITES_PER_FILE) {
      truncated = true;
    }
    for (const site of fileSites) {
      if (callSites.length >= TRACE_REFERENCES_MAX_CALL_SITES) {
        truncated = true;
        break;
      }
      callSites.push(site);
    }
  }

  return {
    symbol: parsed.symbol,
    hits,
    call_sites: callSites,
    files_scanned: filesScanned,
    truncated,
  } satisfies TraceReferencesOutput;
};

function collectTraceCandidates(
  workspaceRoot: string,
  focusFilePath: string | undefined,
  hits: readonly ContextSymbolHit[],
  limit: number,
): TraceCandidate[] {
  const seen = new Set<string>();
  const candidates: TraceCandidate[] = [];
  const add = (filePath: string): void => {
    if (candidates.length >= limit || seen.has(filePath)) {
      return;
    }
    if (!isSafeWorkspaceRelativePath(filePath)) {
      return;
    }
    seen.add(filePath);
    candidates.push({
      filePath,
      absolutePath: toWorkspaceAbsolutePath(workspaceRoot, filePath),
    });
  };

  if (focusFilePath) {
    add(focusFilePath);
  }
  for (const hit of hits) {
    add(hit.file_path);
  }
  return candidates;
}

function findCallSites(input: {
  symbol: string;
  filePath: string;
  content: string;
  definitionStarts: ReadonlySet<string>;
}): TraceCallSite[] {
  const matcher = buildSymbolMatcher(input.symbol);
  if (!matcher) {
    return [];
  }
  const declaration = buildDeclarationMatcher(input.symbol);
  const sites: TraceCallSite[] = [];
  const lines = input.content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    if (input.definitionStarts.has(`${input.filePath}:${lineNumber}`)) {
      continue;
    }
    const line = lines[index] ?? "";
    if (!matcher.test(line)) {
      continue;
    }
    if (declaration?.test(line)) {
      continue;
    }
    const text = truncateText(line.trim(), TRACE_REFERENCES_MAX_LINE_CHARS);
    if (text.length === 0) {
      continue;
    }
    sites.push({ file_path: input.filePath, line: lineNumber, text });
    if (sites.length >= TRACE_REFERENCES_MAX_CALL_SITES_PER_FILE) {
      break;
    }
  }
  return sites;
}

function buildSymbolMatcher(symbol: string): RegExp | undefined {
  const name = symbolSearchName(symbol);
  if (!name) {
    return undefined;
  }
  return new RegExp(`\\b${escapeRegExp(name)}\\b`);
}

function buildDeclarationMatcher(symbol: string): RegExp | undefined {
  const name = symbolSearchName(symbol);
  if (!name) {
    return undefined;
  }
  return new RegExp(
    `\\b(?:function|class|interface|type|enum|namespace|def|fn|func|struct|trait|impl|const|let|var)\\s+${escapeRegExp(name)}\\b`,
  );
}

/** `Foo.bar` / `Foo::bar` / `Foo#bar` 取最后一段作为词法匹配名。 */
function symbolSearchName(symbol: string): string {
  const trimmed = symbol.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const parts = trimmed.split(/[.:#]+/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? trimmed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatTraceReferencesModelContent(output: unknown): ModelMessageContent {
  const parsed = TraceReferencesOutputSchema.safeParse(output);
  if (!parsed.success) {
    return `${TRACE_REFERENCES_TOOL_NAME} returned an invalid result.`;
  }
  return formatTraceReferences(parsed.data);
}

function formatTraceReferences(output: TraceReferencesOutput): string {
  const lines = [
    `<trace_references symbol="${output.symbol}" hits="${output.hits.length}" call_sites="${output.call_sites.length}" files_scanned="${output.files_scanned}">`,
  ];

  if (output.hits.length === 0) {
    lines.push("Hits: none in the index.");
  } else {
    lines.push("Hits:");
    for (const hit of output.hits) {
      const symbol = hit.symbol ?? "(text match)";
      const kind = hit.kind ? ` [${hit.kind}]` : "";
      const signature = hit.signature ? ` — ${hit.signature}` : "";
      lines.push(
        `- ${hit.file_path}:${hit.start_line}-${hit.end_line} ${symbol}${kind}${signature}`,
      );
      if (hit.snippet.length > 0) {
        lines.push(
          hit.snippet
            .split(/\r?\n/)
            .map((line) => `    ${line}`)
            .join("\n"),
        );
      }
    }
  }

  if (output.call_sites.length === 0) {
    lines.push("Call sites: none found in the candidate files.");
  } else {
    lines.push("Call sites:");
    for (const site of output.call_sites) {
      lines.push(`- ${site.file_path}:${site.line}  ${site.text}`);
    }
  }

  if (output.truncated) {
    lines.push("(Results were truncated. Provide `file_path` or use Grep for exhaustive results.)");
  }
  lines.push("</trace_references>");
  return lines.join("\n");
}

export const traceReferencesToolEntry: ToolEntry = {
  capability: "Trace symbol definitions and lexical call sites using the workspace index",
  metadata: {
    name: TRACE_REFERENCES_TOOL_NAME,
    description: TRACE_REFERENCES_DESCRIPTION,
    allowedInPlanMode: true,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: TRACE_REFERENCES_TIMEOUT_MS,
    maxOutputBytes: TRACE_REFERENCES_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: traceReferencesHandler,
  inputSchema: TraceReferencesInputJsonSchema,
  outputSchema: TraceReferencesOutputJsonSchema,
  runtimeInputSchema: TraceReferencesInputSchema,
  runtimeOutputSchema: TraceReferencesOutputSchema,
  formatModelContent: formatTraceReferencesModelContent,
  permission: {
    permission: "read",
    reason: "trace_references only reads indexed files and reports call-site lines",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path", "input"],
    alwaysAllowPatternSources: ["path", "input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: TRACE_REFERENCES_MODEL_BYTES,
    maxModelBytes: TRACE_REFERENCES_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: TRACE_REFERENCES_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    kind: "timed",
    defaultMs: TRACE_REFERENCES_TIMEOUT_MS,
    maxMs: TRACE_REFERENCES_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "trace_references was cancelled before call sites were returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
