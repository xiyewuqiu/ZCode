import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ContextLineageCommitMatch,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryResult,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
  PromptEnhanceIndexStatus,
  PromptEnhanceRequest,
  RepoMapInput,
  RepoMapResult,
  ZCodeWorkspaceModelToolCall,
} from "@zcode/shared";
import {
  PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS,
  buildEnhanceInitialUserMessage,
  chooseEnhanceStrategy,
  collectEnhanceFocusFiles,
  normalizeEvidencePath,
  recordEnhanceAnchorEvidence,
  recordEnhanceRangeEvidence,
  recordEnhanceUrlEvidence,
  visibleEnhanceAnchors,
  type EnhanceEvidenceTracker,
} from "./promptEnhancerCore.js";
import {
  PROMPT_ENHANCE_ANCHOR_LIMIT,
  PROMPT_ENHANCE_LINEAGE_LIMIT,
  PROMPT_ENHANCE_REPO_MAP_TOKENS,
  clampEnhanceText,
  formatEnhanceAnchor,
  formatEnhanceAnchorManifest,
  formatEnhanceLineage,
  formatPromptEnhanceIndexFallback,
  validLineRange,
} from "./promptEnhancerTools.js";

const NO_FILE_READER = "Direct file reading is unavailable. Mark unknown facts unverified; never invent citations.";
const REPO_MAP_CHARS_PER_TOKEN = 4;
const DIAGNOSTIC_LIMIT = 20;

/** 直读只回传实际展示的区间和可见正文；校验真实路径和分页由所在 Host 的文件适配器完成。 */
export interface PromptEnhanceSlice {
  text: string;
  range?: { start: number; end: number; body: string };
}

export interface EnhanceEvidencePorts {
  index?: {
    query(input: ContextQueryInput): Promise<ContextQueryResult>;
    queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult>;
    getRepoSymbolMap?(input: RepoMapInput, signal?: AbortSignal): Promise<RepoMapResult>;
    traceReferences?(
      input: ContextTraceReferencesInput,
      signal?: AbortSignal,
    ): Promise<ContextTraceReferencesResult>;
  };
  readIndexStatus(): PromptEnhanceIndexStatus | undefined | Promise<PromptEnhanceIndexStatus | undefined>;
  indexFailure(error: unknown): PromptEnhanceIndexStatus;
  readSlice?(file: string, start: number, end: number): Promise<PromptEnhanceSlice>;
  gatherDiff?(): Promise<string | undefined>;
}

export function isEnhanceWorkspacePath(path: string): boolean {
  // Windows 的 isAbsolute('/repo') 也为真，resolve 会擅自借用当前盘符，把远端路径变成本机目录。
  return isAbsolute(path) && !path.includes("\0") && (sep !== "\\" || /^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(path));
}

export function enhanceWorkspaceFile(root: string, file: string): string | null {
  // 盘符相对路径会借用进程 cwd；POSIX 文件名中的反斜杠又会被引用守卫认成另一条路径。
  if (!file || /[\0\r\n]/u.test(file) || (sep === "/" && file.includes("\\")) ||
      ((isAbsolute(file) || /^[A-Za-z]:/u.test(file)) && !isEnhanceWorkspacePath(file))) return null;
  const rel = relative(root, resolve(root, file));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

function workspaceFiles(root: string, paths: readonly string[]): string[] {
  return paths.map((path) => enhanceWorkspaceFile(root, path)).filter((path) => path !== null);
}

function workspaceItems<T extends { filePath: string }>(root: string, items: readonly T[], limit: number): T[] {
  return items.slice(0, limit).flatMap((item) => {
    const filePath = enhanceWorkspaceFile(root, item.filePath);
    return filePath ? [{ ...item, filePath }] : [];
  });
}

export function snapshotEnhanceRequest(input: PromptEnhanceRequest): PromptEnhanceRequest {
  // 进程内调用也要有 RPC 的复制边界，外部 provider、编辑器和另一轮不能互换目标或引用白名单。
  const request = structuredClone(input);
  const root = request.workspacePath;
  if (request.focusFiles) {
    request.focusFiles = [...new Set(workspaceFiles(root, request.focusFiles))].slice(0, PROMPT_ENHANCE_ANCHOR_LIMIT);
  }
  if (request.selection) {
    const [selected] = workspaceItems(root, [request.selection], 1);
    if (selected?.text.trim() && validLineRange(selected.startLine, selected.endLine)) request.selection = selected;
    else delete request.selection;
  }
  if (request.diagnostics) {
    request.diagnostics = workspaceItems(root, request.diagnostics, DIAGNOSTIC_LIMIT)
      .filter((item) => validLineRange(item.line, item.line));
  }
  if (request.uncommittedDiff !== undefined) {
    request.uncommittedDiff = clampEnhanceText(request.uncommittedDiff.trim(), PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS);
  }
  return request;
}

type Status = PromptEnhanceIndexStatus | undefined;

// 修复原因（2026-12-27）：冷读、热读和逐跳复核都可能拒绝；只降级索引故障，取消和身份/连接失效仍终止请求。
export async function probeEnhanceIndex(ports: EnhanceEvidencePorts, signal: AbortSignal): Promise<Status> {
  signal.throwIfAborted();
  try {
    const status = await ports.readIndexStatus();
    signal.throwIfAborted();
    return status;
  } catch (error) {
    signal.throwIfAborted();
    return ports.indexFailure(error);
  }
}

function batchStatus(snapshot: Status, ...results: Status[]): Status {
  // 修复原因（2026-12-27）：只有同批查询结果之间才让有线索的 indexMiss 胜过空结果；热快照无行时不发旧清单。
  if (snapshot === "index_disabled" || results.includes("index_disabled")) return "index_disabled";
  if (results.includes("unavailable")) return "unavailable";
  return snapshot ?? (results.includes("partial") ? "partial" : results.find(Boolean));
}

function queryStatus(result?: ContextQueryResult): Status {
  return result?.indexMiss ? (result.items.length ? "partial" : "empty") : undefined;
}

function recordQuery(tracker: EnhanceEvidenceTracker, result: ContextQueryResult, items: ContextQueryItem[]) {
  if (tracker.indexStatus) return;
  if (result.usedVectors) tracker.usedVectors = true;
  // 修复原因（2026-12-27）：未观测不等于明确未使用，且后续 false 不能抹掉同轮已发生的精排。
  if (result.usedRerank !== undefined) tracker.usedRerank = tracker.usedRerank === true || result.usedRerank;
  recordEnhanceAnchorEvidence(tracker, items);
}

function lineageItems(root: string, items: ContextLineageCommitMatch[], limit: number) {
  return items.slice(0, limit).map((item) => ({ ...item, files: workspaceFiles(root, item.files).slice(0, 3) }));
}

function recordLineage(tracker: EnhanceEvidenceTracker, items: ContextLineageCommitMatch[], indexedCommits: number) {
  const text = formatEnhanceLineage(items);
  if (tracker.indexStatus || !text) return;
  // 只有模型收到历史摘要时才展示其索引规模；不能把空命中或降级时丢弃的历史报成已使用。
  tracker.lineageCommits = Math.max(tracker.lineageCommits, indexedCommits);
  for (const item of items) {
    for (const file of item.files) tracker.groundedFiles.add(normalizeEvidencePath(file));
    for (const symbol of item.symbols.slice(0, 4)) tracker.groundedSymbols.add(symbol);
  }
  recordEnhanceUrlEvidence(tracker, text);
}

function liveEvidence(request: PromptEnhanceRequest, status: Status): EnhanceEvidenceTracker {
  const tracker: EnhanceEvidenceTracker = {
    groundedFiles: new Set((request.focusFiles ?? []).map(normalizeEvidencePath)),
    groundedSymbols: new Set(), groundedRanges: new Map(), groundedUrls: new Set(),
    externalSources: new Map(request.externalSources?.map((source) => [source.url, source])),
    usedVectors: false, usedLiveDiff: Boolean(request.uncommittedDiff), lineageCommits: 0, indexStatus: status,
  };
  const selected = request.selection;
  if (selected) recordEnhanceRangeEvidence(tracker, selected.filePath, selected.startLine, selected.endLine);
  for (const item of request.diagnostics ?? []) tracker.groundedFiles.add(normalizeEvidencePath(item.filePath));
  return tracker;
}

interface ToolOutput {
  text: string;
  status?: Status;
  leads?: ContextQueryItem[];
  /** 直读证据绑定实际返回的路径和可见区间，不沿用模型请求的路径别名或越界行号。 */
  slice?: { file: string; range: NonNullable<PromptEnhanceSlice["range"]> };
  /** 并发读取期间不写证据，等同跳最终状态确定后按调用顺序登记。 */
  record?: (tracker: EnhanceEvidenceTracker) => void;
}

async function readTool(
  ports: EnhanceEvidencePorts, workspacePath: string, call: ZCodeWorkspaceModelToolCall,
  allowIndex: boolean, signal: AbortSignal,
): Promise<ToolOutput> {
  signal.throwIfAborted();
  const args = call.input as Record<string, unknown>;
  const index = ports.index;
  try {
    if (call.name === "read_symbol_slice") {
      if (!ports.readSlice) return { text: NO_FILE_READER };
      const file = enhanceWorkspaceFile(workspacePath, String(args.file_path));
      if (!file) return { text: "context_tool_path_outside_workspace: file_path must stay inside the workspace." };
      const { text, range } = await ports.readSlice(file, Number(args.start_line), Number(args.end_line));
      if (!range || !validLineRange(range.start, range.end) || range.start < Number(args.start_line) ||
          range.end > Number(args.end_line)) return { text };
      return { text, slice: { file, range } };
    }
    if (!allowIndex || !index) return { text: "Index tool skipped." };
    const focusFiles = Array.isArray(args.focus_files) ? workspaceFiles(workspacePath, args.focus_files) : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    switch (call.name) {
      case "get_repo_map": {
        if (!index.getRepoSymbolMap) return { text: "RepoMap unavailable; verify known files with read_symbol_slice." };
        const budgetTokens = typeof args.budget_tokens === "number" ? args.budget_tokens : PROMPT_ENHANCE_REPO_MAP_TOKENS;
        const map = await index.getRepoSymbolMap({ workspacePath, focusFiles, budgetTokens }, signal);
        return { text: clampEnhanceText(map.text.trim(), budgetTokens * REPO_MAP_CHARS_PER_TOKEN) ||
          "RepoMap returned no indexed symbols. This does not imply an empty workspace." };
      }
      case "search_symbols":
      case "trace_references": {
        const trace = call.name === "trace_references";
        const symbol = String(trace ? args.symbol : args.query);
        const filePath = typeof args.file_path === "string" ? enhanceWorkspaceFile(workspacePath, args.file_path) ?? undefined : undefined;
        if (args.file_path && !filePath) return { text: "Definition path outside workspace; callers unverified." };
        if (!trace || !index.traceReferences) {
          const count = trace ? Math.min(12, limit ?? 16) : limit ?? PROMPT_ENHANCE_ANCHOR_LIMIT;
          const result = await index.query({ workspacePath, query: symbol, focusFiles: filePath ? [filePath] : focusFiles, limit: count });
          const items = workspaceItems(workspacePath, result.items, count).filter((item) => validLineRange(item.startLine, item.endLine));
          const matches = items.map(formatEnhanceAnchor).join("\n\n") || "(no hits)";
          return {
            text: trace ? `Trace unavailable; symbol matches only, callers unverified:\n${matches}` : matches,
            status: queryStatus(result), leads: items, record: (tracker) => recordQuery(tracker, result, items),
          };
        }
        const count = limit ?? 16;
        const result = await index.traceReferences({ workspacePath, symbol, filePath, limit: count }, signal);
        if (result.symbol !== symbol) return { text: "Trace target mismatch; callers unverified." };
        const definitions = workspaceItems(workspacePath, result.definitions, PROMPT_ENHANCE_ANCHOR_LIMIT)
          .filter((item) => validLineRange(item.startLine, item.endLine));
        const sites = workspaceItems(workspacePath, result.callSites, count).filter((item) => validLineRange(item.line, item.line));
        const truncated = result.truncated || sites.length < result.callSites.length || definitions.length < result.definitions.length;
        const references = sites.map((site) =>
          `- \`${site.filePath}:${site.line}\` [${site.kind}${site.callerSymbol ? ` in ${site.callerSymbol}` : ""}] ${site.text}`,
        ).join("\n");
        return {
          text: `Definitions:\n${definitions.map(formatEnhanceAnchor).join("\n") || "(none)"}\n\nReferences (${sites.length}, truncated=${truncated}):\n${references || "(none)"}`,
          leads: definitions,
          record(tracker) {
            recordEnhanceAnchorEvidence(tracker, definitions);
            for (const site of sites) {
              if (site.callerSymbol) tracker.groundedSymbols.add(site.callerSymbol);
              recordEnhanceRangeEvidence(tracker, site.filePath, site.line, site.line);
              recordEnhanceUrlEvidence(tracker, site.text);
            }
          },
        };
      }
      case "search_git_lineage": {
        const count = limit ?? PROMPT_ENHANCE_LINEAGE_LIMIT;
        const result = await index.queryLineage({ workspacePath, query: String(args.query), limit: count });
        const items = lineageItems(workspacePath, result.items, count);
        return {
          text: formatEnhanceLineage(items) ?? "No matching history. This is not evidence about current source.",
          record: (tracker) => recordLineage(tracker, items, result.indexedCommits),
        };
      }
      default:
        return { text: "Unsupported enhancer tool." };
    }
  } catch (error) {
    signal.throwIfAborted();
    const status = ports.indexFailure(error); // 连接代失效由适配器抛出，禁止换目标重试。
    if (call.name === "read_symbol_slice") return { text: "File read failed; the requested range is unverified." };
    if (call.name === "search_git_lineage" && status !== "index_disabled") {
      return { text: "History unavailable. Verify current source with read_symbol_slice; leave history unverified." };
    }
    return { text: `Tool execution failed (${call.name}).`, status };
  }
}

/** 每次编译独立持有证据。只读冷状态 → 同目标首查 → 热状态复核 → 种子，绝不借另一代兜底。 */
export async function compileEnhanceEvidence(
  request: PromptEnhanceRequest, ports: EnhanceEvidencePorts, initial: Status,
  externalSourceNonce: string | undefined, signal: AbortSignal,
) {
  const { workspacePath } = request;
  const query = request.draft.trim();
  const focusFiles = collectEnhanceFocusFiles(request);
  const { index } = ports;
  const canQuery = !initial || initial === "partial" || initial === "empty";
  const collect = async <T>(read: () => Promise<T>) => {
    signal.throwIfAborted();
    try {
      return { result: await read(), failure: undefined };
    } catch (error) {
      signal.throwIfAborted();
      return { result: undefined, failure: ports.indexFailure(error) };
    }
  };
  const [anchor, history, diff] = await Promise.all([
    index && canQuery ? collect(() => index.query({ workspacePath, query, focusFiles, limit: PROMPT_ENHANCE_ANCHOR_LIMIT })) : undefined,
    index && canQuery ? collect(() => index.queryLineage({ workspacePath, query, limit: PROMPT_ENHANCE_LINEAGE_LIMIT })) : undefined,
    request.uncommittedDiff ?? ports.gatherDiff?.(),
  ]);
  signal.throwIfAborted();
  if (diff) request.uncommittedDiff = clampEnhanceText(diff.trim(), PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS);
  // 冷摘要不能证明实际可用性，也不能覆盖本次拒借、关停或扫盘。历史服务单独失败不影响代码索引。
  let status = initial;
  if (index && canQuery) {
    status = batchStatus(await probeEnhanceIndex(ports, signal), anchor?.failure, queryStatus(anchor?.result),
      history?.failure === "index_disabled" ? "index_disabled" : undefined);
    signal.throwIfAborted();
  }
  const candidates = visibleEnhanceAnchors(request,
    workspaceItems(workspacePath, anchor?.result?.items ?? [], PROMPT_ENHANCE_ANCHOR_LIMIT));
  let strategy = chooseEnhanceStrategy(request, status ? [] : candidates);
  let repoMapText: string | undefined;
  const getMap = index?.getRepoSymbolMap?.bind(index);
  if (getMap && strategy === "fast" && !status) {
    const map = await collect<RepoMapResult>(() => getMap({ workspacePath, focusFiles, budgetTokens: PROMPT_ENHANCE_REPO_MAP_TOKENS }, signal));
    signal.throwIfAborted();
    status = batchStatus(await probeEnhanceIndex(ports, signal), map.failure);
    signal.throwIfAborted();
    if (status) strategy = chooseEnhanceStrategy(request, []);
    else repoMapText = map.result?.text;
  }
  const anchors = !status || status === "partial" ? candidates : [];
  const threshold = Math.max(1, (history?.result?.items[0]?.score ?? 0) * 0.3);
  const lineage = status ? [] : lineageItems(workspacePath, history?.result?.items ?? [], PROMPT_ENHANCE_LINEAGE_LIMIT)
    .filter((item) => item.score >= threshold);
  let tracker = liveEvidence(request, status);
  if (!status && anchor?.result) {
    recordQuery(tracker, anchor.result, strategy === "fast" ? anchors : anchors.map((item) => ({ ...item, snippet: "" })));
    recordLineage(tracker, lineage, history?.result?.indexedCommits ?? 0);
  }
  const canRead = strategy === "agentic" && Boolean(ports.readSlice);
  // 工具 ID 只在一跳内唯一；直接用本轮规范化后的调用对象关联实际读到的证据。
  type DirectSlice = NonNullable<ToolOutput["slice"]>;
  const direct = new Map<ZCodeWorkspaceModelToolCall, DirectSlice>();
  function recordSlice({ file, range }: DirectSlice) {
    recordEnhanceRangeEvidence(tracker, file, range.start, range.end);
    recordEnhanceUrlEvidence(tracker, range.body);
  }
  function degrade(next: Status) {
    // 修复原因（2026-12-27）：跨跳只能继续收紧。无行时连 partial 清单都要撤回，之后 ready 也不恢复旧证据。
    const status = (["index_disabled", "unavailable", "building", "empty", "partial"] as const)
      .find((value) => value === tracker.indexStatus || value === next);
    if (!status || status === tracker.indexStatus) return;
    tracker = liveEvidence(request, status);
    for (const slice of direct.values()) recordSlice(slice);
  }
  return {
    strategy, canRead, anchorCount: anchors.length,
    replayDirectRead(call: ZCodeWorkspaceModelToolCall) {
      const slice = direct.get(call);
      if (!slice) return;
      const { file, range } = slice;
      const replay = {
        id: call.id, name: call.name,
        input: { file_path: file, start_line: range.start, end_line: range.end },
      };
      // partial 后仍会再次撤权。证据跟随替换后的调用对象，不靠跨跳可复用的 ID 认领。
      direct.delete(call);
      direct.set(replay, slice);
      return replay;
    },
    get tracker() { return tracker; },
    seed() {
      const text = buildEnhanceInitialUserMessage({
        request, anchors, lineage, repoMapText, externalSourceNonce, resolvedDiff: request.uncommittedDiff,
        anchorMode: strategy === "agentic" ? "manifest" : "inline", indexStatus: tracker.indexStatus,
      });
      return !canRead && strategy === "agentic" ? `${text}\n\n${NO_FILE_READER}` : text;
    },
    async revalidate() {
      degrade(await probeEnhanceIndex(ports, signal));
    },
    async tools(calls: ZCodeWorkspaceModelToolCall[]) {
      const indexed = !tracker.indexStatus && calls.some((call) => call.name !== "read_symbol_slice");
      // 模型生成期间可撤权；拒绝后不再调用索引，仍放行同跳内独立的直接文件读取。
      if (indexed) await this.revalidate();
      signal.throwIfAborted();
      const outputs = await Promise.all(calls.map((call) => readTool(ports, workspacePath, call, !tracker.indexStatus, signal)));
      signal.throwIfAborted();
      if (indexed && !tracker.indexStatus) {
        const states = outputs.map((output) => output.status);
        const snapshot = states.includes("index_disabled") ? "index_disabled" : await probeEnhanceIndex(ports, signal);
        signal.throwIfAborted();
        degrade(batchStatus(snapshot, ...states));
      }
      const fallback = tracker.indexStatus && formatPromptEnhanceIndexFallback(tracker.indexStatus);
      return outputs.map((output, i) => {
        const call = calls[i]!;
        if (call.name === "read_symbol_slice") {
          // 直读与索引证据分开登记；撤权重建 tracker 时只能回放实际读到的切片。
          if (output.slice) {
            direct.set(call, output.slice);
            recordSlice(output.slice);
          } else if (indexed && fallback) {
            // 并行查询在本跳触发降级时，当前工具结果尚未进入待清理的消息历史。
            return fallback;
          }
        } else if (fallback) {
          const leads = tracker.indexStatus === "partial" ? output.leads ?? [] : [];
          return [fallback, ...leads.map(formatEnhanceAnchorManifest), canRead ? "" : NO_FILE_READER].filter(Boolean).join("\n");
        }
        output.record?.(tracker);
        return output.text;
      });
    },
  };
}
