import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setImmediate as setImmediateAsync } from "node:timers/promises";
import {
  AGENTIC_ENHANCE_CONTEXT_TOOLS,
  AGENTIC_EXPLORE_SYSTEM_INSTRUCTION,
  AGENTIC_FINAL_DRAFT_INSTRUCTION,
  FAST_ENHANCE_SYSTEM_INSTRUCTION,
  PROMPT_ENHANCE_ANCHOR_LIMIT,
  PROMPT_ENHANCE_LINEAGE_LIMIT,
  PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
  PROMPT_ENHANCE_REPO_MAP_TOKENS,
  PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS,
  buildEnhanceCitationRecoveryInstruction,
  buildEnhanceInitialUserMessage,
  chooseEnhanceStrategy,
  clampEnhanceText,
  collectEnhanceFocusFiles,
  collectUsedExternalSources,
  createEnhanceDeltaCoalescer,
  extractEnhanceToolQueryPreview,
  formatEnhanceAnchor,
  formatEnhanceLineage,
  guardEnhanceCitations,
  normalizeEnhanceToolCalls,
  normalizeExternalSources,
  recordEnhanceAnchorEvidence,
  recordEnhanceRangeEvidence,
  recordEnhanceUrlEvidence,
  retrieveExternalEvidence,
  splitEnhanceStreamChunks,
  type EnhanceEvidenceTracker,
} from "@zcode/context-engine";
import { completeNewModelSelection, validateModelSelectionOptions } from "@zcode/provider";
import type {
  ContextQueryResult,
  ModelSelection,
  PromptEnhanceExternalEvidenceProvider,
  PromptEnhanceExternalRetrievalStatus,
  PromptEnhanceExternalSource,
  PromptEnhanceRequest,
  PromptEnhanceResultMetadata,
  PromptEnhanceStreamEvent,
  ZCodeWorkspaceModelMessage,
  ZCodeWorkspaceModelTool,
  ZCodeWorkspaceModelToolCall,
} from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
import type { IContextService } from "#src/context/context.js";
import type { IFileService } from "#src/file/file.js";
import type { IGitService } from "#src/git/git.js";
import type {
  IModelSelectionService,
  ModelSelectionView,
} from "#src/model-provider/providerFacadeServices.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IPromptEnhancerService } from "./promptEnhancer.js";

const log = createServiceLogger("prompt-enhancer");

const SLICE_MAX_LINES = 240;
const SLICE_MAX_CHARS = 8_000;
const MAX_TOOL_CALLS_PER_HOP = 6;
const NO_MODEL_MESSAGE =
  "No model is available for prompt enhancement. Select a model in chat settings first.";

export type PromptEnhancerModelMessage = ZCodeWorkspaceModelMessage;
export type PromptEnhancerModelTool = ZCodeWorkspaceModelTool;
export type PromptEnhancerModelToolCall = ZCodeWorkspaceModelToolCall;

export interface PromptEnhancerModelResult {
  text: string;
  toolCalls?: PromptEnhancerModelToolCall[];
}

export interface PromptEnhancerTextGenerator {
  generateText(input: {
    workspacePath: string;
    selection: ModelSelection;
    messages: readonly PromptEnhancerModelMessage[];
    tools?: readonly PromptEnhancerModelTool[];
    stream?: boolean;
    onDelta?: (text: string) => void;
    signal: AbortSignal;
  }): Promise<string | PromptEnhancerModelResult>;
}

export interface CreatePromptEnhancerServiceOptions {
  contextService: Pick<IContextService, "query" | "queryLineage"> &
    Partial<Pick<IContextService, "getRepoSymbolMap" | "traceReferences">>;
  modelSelection: Pick<IModelSelectionService, "getView">;
  textGenerator: PromptEnhancerTextGenerator;
  fileService?: Pick<IFileService, "readTextFile">;
  gitService?: Pick<IGitService, "getChanges" | "getDiff">;
  /** 可选外部证据 provider；缺省时 externalRetrieval 会明确回退本地增强。 */
  externalEvidenceProvider?: PromptEnhanceExternalEvidenceProvider;
  /** 外部证据 retrieval 超时；仅测试或特殊宿主使用，缺省 15s。 */
  externalEvidenceTimeoutMs?: number;
}

export interface PromptEnhancerService extends IPromptEnhancerService {
  /** 取消所有在途请求并释放事件监听；由 Host 的 dispose 生命周期调用。 */
  dispose(): void;
}

interface ActiveEnhancement {
  controller: AbortController;
  settled: boolean;
  /** 流式增量合并器：done 前必须 flush，否则最后一帧字符会丢在缓冲区里。 */
  flushDeltas?: () => void;
  /** 取消/失败路径丢弃未发出的增量（此时 UI 会恢复原稿，不该再收到残片）。 */
  disposeDeltas?: () => void;
}

function normalizeModelResult(raw: string | PromptEnhancerModelResult): PromptEnhancerModelResult {
  if (typeof raw === "string") return { text: raw };
  return {
    text: raw.text ?? "",
    ...(raw.toolCalls && raw.toolCalls.length > 0 ? { toolCalls: raw.toolCalls } : {}),
  };
}

function resolveSelectableSelection(
  view: ModelSelectionView,
  selection: ModelSelection | undefined,
): ModelSelection | null {
  if (!selection) return null;
  const provider = view.providers.find((item) => item.providerId === selection.providerId);
  const model = provider?.models.find((item) => item.modelId === selection.modelId);
  if (!provider || !model) return null;
  const validation = validateModelSelectionOptions(model, selection);
  if (validation.ok) return selection;
  return validation.code === "reasoning-level-missing"
    ? (completeNewModelSelection(view, selection) ?? null)
    : null;
}

function resolveSelection(
  request: PromptEnhanceRequest,
  view: ModelSelectionView,
): ModelSelection | null {
  const preferred = (): ModelSelection | null =>
    resolveSelectableSelection(view, view.preferredSelection);
  const explicit = request.enhancerModel;
  if (!explicit) return preferred();
  const providerId = explicit.providerId.trim();
  const modelId = explicit.modelId.trim();
  if (!providerId || !modelId) return preferred();
  return completeNewModelSelection(view, { providerId, modelId }) ?? preferred();
}

function safeWorkspaceFilePath(workspacePath: string, relOrAbs: string): string | null {
  const trimmed = relOrAbs.trim();
  if (!trimmed) return null;
  const root = resolve(workspacePath);
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const rel = relative(root, abs);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return abs;
}

/**
 * 提示词增强服务 V2（Host 侧自适应 Fast-Path / 多跳 Agentic + 真流式 Token 输出）。
 */
export function createPromptEnhancerService(
  options: CreatePromptEnhancerServiceOptions,
): PromptEnhancerService {
  const emitter = new Emitter<PromptEnhanceStreamEvent>();
  const active = new Map<string, ActiveEnhancement>();
  let disposed = false;

  const emit = (event: PromptEnhanceStreamEvent): void => {
    if (disposed) return;
    try {
      emitter.fire(event);
    } catch (error) {
      log.warn(undefined, "分发提示词增强事件失败", {
        requestId: event.requestId,
        type: event.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const fail = (requestId: string, state: ActiveEnhancement, message: string): void => {
    if (state.settled) return;
    state.settled = true;
    active.delete(requestId);
    state.disposeDeltas?.();
    emit({ requestId, type: "error", message });
  };

  const finish = (
    requestId: string,
    state: ActiveEnhancement,
    text: string,
    metadata?: PromptEnhanceResultMetadata,
  ): void => {
    if (state.settled) return;
    state.settled = true;
    active.delete(requestId);
    // 先发出缓冲区的最后一帧，再发权威 done：允许 UI 靠 delta 累积的路径也不缺尾字符。
    state.flushDeltas?.();
    emit({ requestId, type: "done", text, ...(metadata ? { metadata } : {}) });
  };

  const emitFallbackChunksIfNeeded = async (
    requestId: string,
    state: ActiveEnhancement,
    text: string,
    alreadyStreamedChars: number,
  ): Promise<void> => {
    if (alreadyStreamedChars > 0) return;
    for (const chunk of splitEnhanceStreamChunks(text)) {
      if (state.settled || state.controller.signal.aborted) return;
      emit({ requestId, type: "delta", text: chunk });
      await setImmediateAsync();
    }
  };

  const gatherLiveDiff = async (request: PromptEnhanceRequest): Promise<string | undefined> => {
    const provided = request.uncommittedDiff?.trim();
    if (provided) return provided;
    if (!options.gitService) return undefined;
    try {
      const changes = await options.gitService.getChanges({
        workspacePath: request.workspacePath,
        sourceId: "unstaged",
      });
      if (changes.length === 0) return undefined;
      const focusSet = new Set((request.focusFiles ?? []).map((f) => f.replace(/\\/g, "/")));
      const prioritized = [...changes]
        .sort((a, b) => {
          const af = focusSet.has(a.workspaceRelativePath) ? 1 : 0;
          const bf = focusSet.has(b.workspaceRelativePath) ? 1 : 0;
          return bf - af;
        })
        .slice(0, 3);
      const patches: string[] = [];
      let totalChars = 0;
      for (const change of prioritized) {
        if (totalChars >= PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS) break;
        const diff = await options.gitService.getDiff({
          workspacePath: request.workspacePath,
          path: change.path,
          staged: false,
          sourceId: "unstaged",
        });
        if (!diff.patch?.trim()) continue;
        const remaining = PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS - totalChars;
        const patch = diff.patch.trim().slice(0, remaining);
        patches.push(patch);
        totalChars += patch.length;
      }
      return patches.length > 0 ? patches.join("\n\n") : undefined;
    } catch {
      return undefined;
    }
  };

  const runToolCall = async (
    request: PromptEnhanceRequest,
    toolCall: PromptEnhancerModelToolCall,
    tracker: EnhanceEvidenceTracker,
  ): Promise<string> => {
    const args =
      toolCall.input && typeof toolCall.input === "object"
        ? (toolCall.input as Record<string, unknown>)
        : {};
    try {
      switch (toolCall.name) {
        case "get_repo_map": {
          if (!options.contextService.getRepoSymbolMap) {
            return "get_repo_map is not available on this host.";
          }
          const focusFiles = Array.isArray(args.focus_files)
            ? args.focus_files.filter((x): x is string => typeof x === "string")
            : undefined;
          const budget =
            typeof args.budget_tokens === "number"
              ? Math.max(400, Math.min(2_500, Math.floor(args.budget_tokens)))
              : PROMPT_ENHANCE_REPO_MAP_TOKENS;
          const map = await options.contextService.getRepoSymbolMap({
            workspacePath: request.workspacePath,
            ...(focusFiles && focusFiles.length > 0 ? { focusFiles } : {}),
            budgetTokens: budget,
          });
          return map.text || "(RepoMap returned no indexed symbols.)";
        }
        case "search_symbols": {
          const query = typeof args.query === "string" ? args.query.trim() : "";
          if (!query) return "Error: query must be non-empty.";
          const focusFiles = Array.isArray(args.focus_files)
            ? args.focus_files.filter((x): x is string => typeof x === "string")
            : undefined;
          const limit =
            typeof args.limit === "number" ? Math.max(1, Math.min(20, Math.floor(args.limit))) : 8;
          const res = await options.contextService.query({
            workspacePath: request.workspacePath,
            query,
            ...(focusFiles && focusFiles.length > 0 ? { focusFiles } : {}),
            limit,
          });
          if (res.usedVectors) tracker.usedVectors = true;
          if (res.usedRerank) tracker.usedRerank = true;
          recordEnhanceAnchorEvidence(tracker, res.items);
          return res.items.length === 0
            ? `No matches for "${query}".`
            : res.items.map((item) => formatEnhanceAnchor(item)).join("\n\n");
        }
        case "trace_references": {
          const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
          if (!symbol) return "Error: symbol must be non-empty.";
          const filePath = typeof args.file_path === "string" ? args.file_path.trim() : undefined;
          const limit =
            typeof args.limit === "number" ? Math.max(1, Math.min(30, Math.floor(args.limit))) : 16;
          if (options.contextService.traceReferences) {
            const trace = await options.contextService.traceReferences({
              workspacePath: request.workspacePath,
              symbol,
              ...(filePath ? { filePath } : {}),
              limit,
            });
            recordEnhanceAnchorEvidence(tracker, trace.definitions);
            for (const s of trace.callSites) {
              tracker.groundedFiles.add(s.filePath);
              if (s.callerSymbol) tracker.groundedSymbols.add(s.callerSymbol);
              recordEnhanceRangeEvidence(tracker, s.filePath, s.line, s.line);
              recordEnhanceUrlEvidence(tracker, s.text);
            }
            const defsText = trace.definitions.map((d) => formatEnhanceAnchor(d)).join("\n");
            const sitesText = trace.callSites
              .map(
                (s) =>
                  `- \`${s.filePath}:${s.line}\` [${s.kind}${s.callerSymbol ? ` in ${s.callerSymbol}` : ""}] ${s.text}`,
              )
              .join("\n");
            return `Definitions:\n${defsText || "(none)"}\n\nReferences (${trace.callSites.length}):\n${sitesText || "(none)"}`;
          }
          const fallback = await options.contextService.query({
            workspacePath: request.workspacePath,
            query: symbol,
            ...(filePath ? { focusFiles: [filePath] } : {}),
            limit: Math.min(12, limit),
          });
          if (fallback.usedVectors) tracker.usedVectors = true;
          if (fallback.usedRerank) tracker.usedRerank = true;
          recordEnhanceAnchorEvidence(tracker, fallback.items);
          return fallback.items.map((i) => formatEnhanceAnchor(i)).join("\n\n") || "(no hits)";
        }
        case "read_symbol_slice": {
          const filePath = typeof args.file_path === "string" ? args.file_path.trim() : "";
          if (!filePath || !options.fileService) return "File slice reading is unavailable.";
          const abs = safeWorkspaceFilePath(request.workspacePath, filePath);
          if (!abs) return `Error: file_path is outside workspace: ${filePath}`;
          const slice = await options.fileService.readTextFile({ path: abs });
          if (slice.isBinary) return `File is binary: ${filePath}`;
          const lines = slice.content.split(/\r?\n/u);
          const start = Math.max(
            1,
            typeof args.start_line === "number" ? Math.floor(args.start_line) : 1,
          );
          const end = Math.min(
            lines.length,
            typeof args.end_line === "number"
              ? Math.min(start + SLICE_MAX_LINES - 1, Math.floor(args.end_line))
              : Math.min(lines.length, start + SLICE_MAX_LINES - 1),
          );
          if (start > lines.length) {
            return `File ${filePath} has ${lines.length} lines; start_line=${start} is past EOF.`;
          }
          const rel = relative(resolve(request.workspacePath), abs).replace(/\\/g, "/");
          tracker.groundedFiles.add(rel);
          const numbered = lines
            .slice(start - 1, end)
            .map((line, i) => `${start + i}: ${line}`)
            .join("\n");
          recordEnhanceRangeEvidence(tracker, rel, start, end);
          recordEnhanceUrlEvidence(tracker, numbered);
          return `File: \`${rel}:${start}-${end}\`\n${clampEnhanceText(numbered, SLICE_MAX_CHARS)}`;
        }
        case "search_git_lineage": {
          const query = typeof args.query === "string" ? args.query.trim() : "";
          if (!query) return "Error: query must be non-empty.";
          const limit =
            typeof args.limit === "number" ? Math.max(1, Math.min(6, Math.floor(args.limit))) : 3;
          const res = await options.contextService.queryLineage({
            workspacePath: request.workspacePath,
            query,
            limit,
          });
          tracker.lineageCommits = Math.max(tracker.lineageCommits, res.indexedCommits);
          const formatted = formatEnhanceLineage(res.items);
          for (const commit of res.items) {
            for (const f of commit.files) tracker.groundedFiles.add(f);
            for (const s of commit.symbols) tracker.groundedSymbols.add(s);
          }
          if (formatted) recordEnhanceUrlEvidence(tracker, formatted);
          return formatted ?? "(No relevant git commits found.)";
        }
        default:
          return `Unsupported tool: ${toolCall.name}`;
      }
    } catch (error) {
      return `Tool execution failed (${toolCall.name}): ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  return {
    onDidEnhanceEvent: emitter.event,

    async enhance(request: PromptEnhanceRequest): Promise<void> {
      const startedAt = Date.now();
      const requestId = request.requestId;
      if (disposed) {
        emit({ requestId, type: "error", message: "prompt_enhance_unavailable" });
        return;
      }
      if (active.has(requestId)) {
        emit({ requestId, type: "error", message: "prompt_enhance_duplicate_request" });
        return;
      }
      if (!request.requestId.trim() || !request.draft.trim() || !request.workspacePath.trim()) {
        emit({ requestId, type: "error", message: "prompt_enhance_invalid_request" });
        return;
      }

      const state: ActiveEnhancement = { controller: new AbortController(), settled: false };
      active.set(requestId, state);
      // 逐 token 跨进程 emit 会让 renderer 每秒重渲染数百次；这里按 ~16ms 合并。
      const deltas = createEnhanceDeltaCoalescer({
        emit: (text) => emit({ requestId, type: "delta", text }),
      });
      state.flushDeltas = deltas.flush;
      state.disposeDeltas = deltas.dispose;
      emit({ requestId, type: "started" });

      try {
        let view: ModelSelectionView;
        try {
          view = await options.modelSelection.getView();
        } catch (error) {
          fail(
            requestId,
            state,
            error instanceof Error && error.message.trim() ? error.message : NO_MODEL_MESSAGE,
          );
          return;
        }
        if (state.settled || state.controller.signal.aborted) return;
        const selection = resolveSelection(request, view);
        if (!selection) {
          fail(requestId, state, NO_MODEL_MESSAGE);
          return;
        }

        emit({
          requestId,
          type: "progress",
          stage: "collecting_context",
          message: "Searching the workspace index for draft anchors",
        });

        const focusFiles = collectEnhanceFocusFiles(request);
        let externalRetrievalStatus: PromptEnhanceExternalRetrievalStatus | undefined;
        let retrievedExternalSources: PromptEnhanceExternalSource[] = [];
        if (request.externalRetrieval?.enabled) {
          emit({
            requestId,
            type: "progress",
            stage: "retrieving",
            message: "Retrieving external evidence",
          });
          const retrieval = await retrieveExternalEvidence({
            provider: options.externalEvidenceProvider,
            request,
            workspacePath: request.workspacePath,
            signal: state.controller.signal,
            ...(options.externalEvidenceTimeoutMs !== undefined
              ? { timeoutMs: options.externalEvidenceTimeoutMs }
              : {}),
          });
          if (state.settled || state.controller.signal.aborted) return;
          externalRetrievalStatus = retrieval.status;
          retrievedExternalSources = retrieval.sources;
          if (retrieval.status !== "used") {
            emit({
              requestId,
              type: "progress",
              stage: "retrieving",
              message: `External evidence retrieval ${retrieval.status}; continuing with local context`,
            });
          }
        }
        const externalSources = normalizeExternalSources([
          ...(request.externalSources ?? []),
          ...retrievedExternalSources,
        ]);
        const externalSourceNonce = externalSources.length > 0 ? randomUUID() : undefined;
        const tracker: EnhanceEvidenceTracker = {
          groundedFiles: new Set(focusFiles ?? []),
          groundedSymbols: new Set(),
          groundedRanges: new Map(),
          groundedUrls: new Set(),
          externalSources: new Map(externalSources.map((source) => [source.url, source])),
          usedVectors: false,
          usedRerank: false,
          usedCochange: false,
          usedLiveDiff: false,
          lineageCommits: 0,
        };
        for (const diag of request.diagnostics ?? []) {
          if (diag.filePath) tracker.groundedFiles.add(diag.filePath);
        }
        if (request.selection) {
          recordEnhanceRangeEvidence(
            tracker,
            request.selection.filePath,
            request.selection.startLine,
            request.selection.endLine,
          );
        }

        const [anchorResult, lineageResult, resolvedDiff] = await Promise.all([
          options.contextService
            .query({
              workspacePath: request.workspacePath,
              query: request.draft.trim(),
              limit: PROMPT_ENHANCE_ANCHOR_LIMIT,
              ...(focusFiles ? { focusFiles } : {}),
            })
            .catch((): ContextQueryResult => ({ items: [], total: 0, usedVectors: false })),
          options.contextService
            .queryLineage({
              workspacePath: request.workspacePath,
              query: request.draft.trim(),
              limit: PROMPT_ENHANCE_LINEAGE_LIMIT,
            })
            .catch(() => ({ items: [], total: 0, indexedCommits: 0 })),
          gatherLiveDiff(request),
        ]);
        if (state.settled || state.controller.signal.aborted) return;

        if (anchorResult.usedVectors) tracker.usedVectors = true;
        if (anchorResult.usedRerank) tracker.usedRerank = true;
        if (resolvedDiff) tracker.usedLiveDiff = true;
        tracker.lineageCommits = lineageResult.indexedCommits;
        const anchors = anchorResult.items.slice(0, PROMPT_ENHANCE_ANCHOR_LIMIT);
        recordEnhanceAnchorEvidence(tracker, anchors);
        if (anchors.length === 0 || anchorResult.indexMiss === true) {
          // 冷启动可见性：索引未就绪/扫描盘命中时，这里原本会长时间停在 collecting_context。
          // 现在明确告诉用户"索引还没内容，改用逐跳工具探索"，并让策略路由强制走 agentic。
          emit({
            requestId,
            type: "progress",
            stage: "collecting_context",
            message:
              "Workspace index has no anchors yet (cold start or still building); switching to multi-hop tool exploration",
          });
        }
        const topLineageScore = lineageResult.items[0]?.score ?? 0;
        const lineage = lineageResult.items
          .slice(0, PROMPT_ENHANCE_LINEAGE_LIMIT)
          .filter((item) => item.score >= Math.max(1, topLineageScore * 0.3));

        const strategy = chooseEnhanceStrategy(request, anchors);
        // 决策：agentic 路径不再内联 RepoMap 正文与锚点 snippet。
        // M5 要求初始消息只发清单（path + 符号 + 一行理由），正文交给 read_symbol_slice；
        // fast 路径没有工具，必须保留内联 snippet，否则模型无据可依。
        const anchorMode = strategy === "agentic" ? "manifest" : "inline";
        if (strategy === "agentic") {
          emit({
            requestId,
            type: "progress",
            stage: "retrieving",
            message:
              "Sending anchor manifest; function bodies load on demand via read_symbol_slice",
          });
        }
        if (state.settled || state.controller.signal.aborted) return;

        const userSeed = buildEnhanceInitialUserMessage({
          request,
          anchors,
          lineage,
          resolvedDiff,
          externalSourceNonce,
          externalSources,
          anchorMode,
        });

        let finalText = "";
        let hopsUsed = 0;

        if (strategy === "fast") {
          emit({
            requestId,
            type: "progress",
            stage: "drafting",
            message: "Streaming enhanced prompt",
          });
          let streamedChars = 0;
          const res = normalizeModelResult(
            await options.textGenerator.generateText({
              workspacePath: request.workspacePath,
              selection,
              messages: [
                { role: "system", content: FAST_ENHANCE_SYSTEM_INSTRUCTION },
                { role: "user", content: userSeed },
              ],
              stream: true,
              onDelta: (delta) => {
                if (state.settled || state.controller.signal.aborted || !delta) return;
                streamedChars += delta.length;
                deltas.push(delta);
              },
              signal: state.controller.signal,
            }),
          );
          finalText = res.text.trim();
          if (state.settled || state.controller.signal.aborted) return;
          if (!finalText) {
            fail(requestId, state, "prompt_enhance_empty");
            return;
          }
          await emitFallbackChunksIfNeeded(requestId, state, finalText, streamedChars);
        } else {
          const messages: PromptEnhancerModelMessage[] = [
            { role: "system", content: AGENTIC_EXPLORE_SYSTEM_INSTRUCTION },
            { role: "user", content: userSeed },
          ];
          const explorationHops = PROMPT_ENHANCE_MAX_AGENTIC_HOPS - 1;
          // 守卫当循环控制器：只在合成前用一次补充检索核实被守卫判死的引用。
          let citationRecoveryUsed = false;
          for (let hop = 1; hop <= explorationHops; hop += 1) {
            if (state.settled || state.controller.signal.aborted) return;
            hopsUsed = hop;
            emit({
              requestId,
              type: "progress",
              stage: "agentic_hop",
              hop,
              maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              message: `Agentic context hop ${hop}/${PROMPT_ENHANCE_MAX_AGENTIC_HOPS}`,
            });
            const hopResult = normalizeModelResult(
              await options.textGenerator.generateText({
                workspacePath: request.workspacePath,
                selection,
                messages,
                tools: AGENTIC_ENHANCE_CONTEXT_TOOLS,
                // 探索跳也开启底层 SSE 流式接收（不往编辑器吐中间推理文本），防止慢推理网关非流式超时。
                stream: true,
                onDelta: () => undefined,
                signal: state.controller.signal,
              }),
            );
            if (state.settled || state.controller.signal.aborted) return;

            const toolCalls = normalizeEnhanceToolCalls(
              hopResult.toolCalls,
              MAX_TOOL_CALLS_PER_HOP,
            );
            if (toolCalls.length === 0) {
              const candidate = hopResult.text.trim();
              // 模型宣布"写完了"时先探测一次守卫：若有引用会被剥掉，就把这些精确路径
              // 交回模型多花一跳去核实（而不是留到终稿里静默改写用户看到的锚点）。
              if (!citationRecoveryUsed && hop < explorationHops && candidate) {
                const probe = guardEnhanceCitations({
                  text: candidate,
                  tracker,
                  request,
                  externalSourceNonce,
                });
                if (probe.strippedCitationCount > 0 && probe.strippedCitations.length > 0) {
                  citationRecoveryUsed = true;
                  emit({
                    requestId,
                    type: "progress",
                    stage: "agentic_hop",
                    hop,
                    maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
                    message: `Verifying ${probe.strippedCitationCount} unconfirmed citation(s) before synthesis`,
                  });
                  messages.push({ role: "assistant", content: hopResult.text });
                  messages.push({
                    role: "user",
                    content: buildEnhanceCitationRecoveryInstruction(probe.strippedCitations),
                  });
                  continue;
                }
              }
              finalText = candidate;
              break;
            }

            messages.push({ role: "assistant", content: hopResult.text, toolCalls });
            const primaryTool = toolCalls[0]!;
            const preview = extractEnhanceToolQueryPreview(primaryTool.input);
            emit({
              requestId,
              type: "progress",
              stage: "agentic_hop",
              hop,
              maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              toolName: primaryTool.name,
              ...(preview ? { query: preview } : {}),
              message: `Running ${toolCalls.map((t) => t.name).join(", ")}`,
            });
            const toolOutputs = await Promise.all(
              toolCalls.map(async (tc) => ({
                tc,
                output: await runToolCall(request, tc, tracker),
              })),
            );
            if (state.settled || state.controller.signal.aborted) return;
            for (const { tc, output } of toolOutputs) {
              messages.push({
                role: "tool",
                toolCallId: tc.id,
                toolName: tc.name,
                content: output,
              });
            }
          }

          if (finalText) {
            await emitFallbackChunksIfNeeded(requestId, state, finalText, 0);
          } else {
            hopsUsed = PROMPT_ENHANCE_MAX_AGENTIC_HOPS;
            emit({
              requestId,
              type: "progress",
              stage: "drafting",
              hop: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              message: "Streaming verified prompt synthesis",
            });
            messages.push({ role: "user", content: AGENTIC_FINAL_DRAFT_INSTRUCTION });
            let streamedChars = 0;
            const draftRes = normalizeModelResult(
              await options.textGenerator.generateText({
                workspacePath: request.workspacePath,
                selection,
                messages,
                stream: true,
                onDelta: (delta) => {
                  if (state.settled || state.controller.signal.aborted || !delta) return;
                  streamedChars += delta.length;
                  deltas.push(delta);
                },
                signal: state.controller.signal,
              }),
            );
            finalText = draftRes.text.trim();
            if (state.settled || state.controller.signal.aborted) return;
            if (!finalText) {
              fail(requestId, state, "prompt_enhance_empty");
              return;
            }
            await emitFallbackChunksIfNeeded(requestId, state, finalText, streamedChars);
          }
        }

        if (state.settled || state.controller.signal.aborted) return;
        const guarded = guardEnhanceCitations({
          text: finalText,
          tracker,
          request,
          externalSourceNonce,
        });
        finalText = guarded.text;
        const usedExternalSources = collectUsedExternalSources(finalText, externalSources);
        const metadata: PromptEnhanceResultMetadata = {
          strategy,
          hopsUsed,
          groundedFiles: [...tracker.groundedFiles].slice(0, 24),
          groundedSymbols: [...tracker.groundedSymbols].slice(0, 24),
          lineageCommits: tracker.lineageCommits,
          usedLiveDiff: tracker.usedLiveDiff,
          usedVectors: tracker.usedVectors,
          ...(tracker.usedRerank ? { usedRerank: true } : {}),
          ...(tracker.usedCochange ? { usedCochange: true } : {}),
          ...(guarded.strippedCitationCount > 0
            ? { strippedCitationCount: guarded.strippedCitationCount }
            : {}),
          ...(guarded.strippedExternalUrlCount > 0
            ? { strippedExternalUrlCount: guarded.strippedExternalUrlCount }
            : {}),
          usedExternalSources: usedExternalSources.length > 0,
          ...(usedExternalSources.length > 0
            ? {
                externalSources: usedExternalSources.map((source) => ({
                  url: source.url,
                  ...(source.title ? { title: source.title } : {}),
                })),
              }
            : {}),
          ...(externalRetrievalStatus ? { externalRetrievalStatus } : {}),
          durationMs: Date.now() - startedAt,
        };
        finish(requestId, state, finalText, metadata);
      } catch (error) {
        if (state.settled || state.controller.signal.aborted) return;
        fail(
          requestId,
          state,
          error instanceof Error && error.message.trim() ? error.message : "prompt_enhance_failed",
        );
      }
    },

    cancel(requestId: string): void {
      const state = active.get(requestId);
      if (!state) return;
      state.settled = true;
      active.delete(requestId);
      state.controller.abort();
      state.disposeDeltas?.();
      emit({ requestId, type: "error", message: "cancelled" });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const state of active.values()) {
        state.settled = true;
        state.controller.abort();
        state.disposeDeltas?.();
      }
      active.clear();
      emitter.dispose();
    },
  };
}
