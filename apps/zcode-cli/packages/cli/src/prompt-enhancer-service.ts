import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  AGENTIC_ENHANCE_CONTEXT_TOOLS,
  AGENTIC_EXPLORE_SYSTEM_INSTRUCTION,
  AGENTIC_FINAL_DRAFT_INSTRUCTION,
  FAST_ENHANCE_SYSTEM_INSTRUCTION,
  PROMPT_ENHANCE_ANCHOR_LIMIT,
  PROMPT_ENHANCE_LINEAGE_LIMIT,
  PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
  PROMPT_ENHANCE_REPO_MAP_TOKENS,
  PROMPT_ENHANCE_SNIPPET_MAX_CHARS,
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
  getContextEngine,
  guardEnhanceCitations,
  normalizeEnhanceToolCalls,
  normalizeExternalSources,
  recordEnhanceAnchorEvidence,
  recordEnhanceRangeEvidence,
  recordEnhanceUrlEvidence,
  retrieveExternalEvidence,
  type EnhanceEvidenceTracker,
} from "@zcode/core";
import type { ModelInputMessage, ModelToolCall, ModelToolContract } from "@zcode/contracts";
import type { CliPromptEnhancerService } from "@zcode/bootstrap";
import type {
  ContextQueryResult,
  PromptEnhanceExternalEvidenceProvider,
  PromptEnhanceExternalRetrievalStatus,
  PromptEnhanceExternalSource,
  PromptEnhanceRequest,
  PromptEnhanceResultMetadata,
  PromptEnhanceStreamEvent,
} from "@zcode/shared";

const SLICE_MAX_CHARS = 8_000;

export type PromptEnhanceGenerateText = (input: {
  abortSignal: AbortSignal;
  messages: ModelInputMessage[];
  tools?: ModelToolContract[];
  stream?: boolean;
  onTextDelta?: (text: string) => void;
}) => Promise<string | { text: string; toolCalls?: ModelToolCall[] }>;

export function createCliPromptEnhancerService(input: {
  generateText: PromptEnhanceGenerateText;
  /** 可选外部证据 provider；缺省时 externalRetrieval 会明确回退本地增强。 */
  externalEvidenceProvider?: PromptEnhanceExternalEvidenceProvider;
  /** 外部证据 retrieval 超时；仅测试或特殊宿主使用，缺省 15s。 */
  externalEvidenceTimeoutMs?: number;
}): CliPromptEnhancerService {
  const listeners = new Set<(event: PromptEnhanceStreamEvent) => void>();
  const controllers = new Map<string, AbortController>();

  const emit = (event: PromptEnhanceStreamEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不能中断增强任务或其它订阅者。
      }
    }
  };

  return {
    async enhance(request: PromptEnhanceRequest): Promise<void> {
      if (controllers.has(request.requestId)) return;
      const startedAt = Date.now();
      const controller = new AbortController();
      controllers.set(request.requestId, controller);
      // 同 host 侧：逐 token emit 会让 TUI 每帧重排整段草稿，这里按 ~16ms 合并。
      const deltas = createEnhanceDeltaCoalescer({
        emit: (text) => emit({ requestId: request.requestId, type: "delta", text }),
      });
      emit({ requestId: request.requestId, type: "started" });
      try {
        emit({
          requestId: request.requestId,
          type: "progress",
          stage: "collecting_context",
          message: "Searching the workspace index for draft anchors",
        });

        const focusFiles = collectEnhanceFocusFiles(request);
        let externalRetrievalStatus: PromptEnhanceExternalRetrievalStatus | undefined;
        let retrievedExternalSources: PromptEnhanceExternalSource[] = [];
        if (request.externalRetrieval?.enabled) {
          emit({
            requestId: request.requestId,
            type: "progress",
            stage: "retrieving",
            message: "Retrieving external evidence",
          });
          const retrieval = await retrieveExternalEvidence({
            provider: input.externalEvidenceProvider,
            request,
            workspacePath: request.workspacePath,
            signal: controller.signal,
            ...(input.externalEvidenceTimeoutMs !== undefined
              ? { timeoutMs: input.externalEvidenceTimeoutMs }
              : {}),
          });
          if (controller.signal.aborted) return;
          externalRetrievalStatus = retrieval.status;
          retrievedExternalSources = retrieval.sources;
          if (retrieval.status !== "used") {
            emit({
              requestId: request.requestId,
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
          usedLiveDiff: Boolean(request.uncommittedDiff?.trim()),
          lineageCommits: 0,
        };
        if (request.selection?.filePath) tracker.groundedFiles.add(request.selection.filePath);
        if (request.selection) {
          recordEnhanceRangeEvidence(
            tracker,
            request.selection.filePath,
            request.selection.startLine,
            request.selection.endLine,
          );
        }

        const engine = safeGetContextEngine(request.workspacePath);
        const [queryRes, lineageRes] = engine
          ? await Promise.all([
              engine
                .queryContext({
                  workspacePath: request.workspacePath,
                  query: request.draft.trim(),
                  ...(focusFiles ? { focusFiles } : {}),
                  limit: PROMPT_ENHANCE_ANCHOR_LIMIT,
                })
                .catch((): ContextQueryResult => ({ items: [], total: 0, usedVectors: false })),
              engine
                .queryLineage({
                  workspacePath: request.workspacePath,
                  query: request.draft.trim(),
                  limit: PROMPT_ENHANCE_LINEAGE_LIMIT,
                })
                .catch(() => ({ items: [], total: 0, indexedCommits: 0 })),
            ])
          : [
              { items: [], total: 0, usedVectors: false } as ContextQueryResult,
              { items: [], total: 0, indexedCommits: 0 },
            ];
        if (controller.signal.aborted) return;

        if (queryRes.usedVectors) tracker.usedVectors = true;
        if (queryRes.usedRerank) tracker.usedRerank = true;
        tracker.lineageCommits = lineageRes.indexedCommits;
        const anchors = queryRes.items.slice(0, PROMPT_ENHANCE_ANCHOR_LIMIT);
        recordEnhanceAnchorEvidence(tracker, anchors);
        if (anchors.length === 0 || queryRes.indexMiss === true) {
          // 冷启动可见性：索引未就绪时不再静默停在 collecting_context。
          emit({
            requestId: request.requestId,
            type: "progress",
            stage: "collecting_context",
            message:
              "Workspace index has no anchors yet (cold start or still building); switching to multi-hop tool exploration",
          });
        }
        const topLineageScore = lineageRes.items[0]?.score ?? 0;
        const lineage = lineageRes.items
          .slice(0, PROMPT_ENHANCE_LINEAGE_LIMIT)
          .filter((c) => c.score >= Math.max(1, topLineageScore * 0.3));

        const strategy = chooseEnhanceStrategy(request, anchors);
        if (strategy === "agentic") {
          emit({
            requestId: request.requestId,
            type: "progress",
            stage: "retrieving",
            message: "Sending anchor manifest; function bodies load on demand via read_symbol_slice",
          });
        }
        if (controller.signal.aborted) return;

        // 决策（M5）：agentic 初始消息只发锚点清单，RepoMap 正文交给 get_repo_map 按需拉取；
        // fast 路径没有工具，仍保留内联 snippet。
        const userSeed = buildEnhanceInitialUserMessage({
          request,
          anchors,
          lineage,
          resolvedDiff: request.uncommittedDiff?.trim() || undefined,
          externalSourceNonce,
          externalSources,
          anchorMode: strategy === "agentic" ? "manifest" : "inline",
        });

        let finalText = "";
        let hopsUsed = 0;

        if (strategy === "fast") {
          emit({
            requestId: request.requestId,
            type: "progress",
            stage: "drafting",
            message: "Streaming enhanced prompt",
          });
          let streamedChars = 0;
          const res = normalizeCliModelOutput(
            await input.generateText({
              abortSignal: controller.signal,
              messages: [
                { role: "system", content: FAST_ENHANCE_SYSTEM_INSTRUCTION },
                { role: "user", content: userSeed },
              ],
              stream: true,
              onTextDelta: (delta) => {
                if (controller.signal.aborted || !delta) return;
                streamedChars += delta.length;
                deltas.push(delta);
              },
            }),
          );
          if (controller.signal.aborted) return;
          finalText = res.text.trim();
          if (!finalText) throw new Error("The model returned an empty prompt.");
          if (streamedChars === 0)
            emit({ requestId: request.requestId, type: "delta", text: finalText });
        } else {
          const messages: ModelInputMessage[] = [
            { role: "system", content: AGENTIC_EXPLORE_SYSTEM_INSTRUCTION },
            { role: "user", content: userSeed },
          ];
          const tools: ModelToolContract[] = AGENTIC_ENHANCE_CONTEXT_TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          }));
          const explorationHops = PROMPT_ENHANCE_MAX_AGENTIC_HOPS - 1;
          // 守卫当循环控制器：合成前最多用一跳核实被守卫判死的引用（与 host 侧一致）。
          let citationRecoveryUsed = false;
          for (let hop = 1; hop <= explorationHops; hop += 1) {
            if (controller.signal.aborted) return;
            hopsUsed = hop;
            emit({
              requestId: request.requestId,
              type: "progress",
              stage: "agentic_hop",
              hop,
              maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              message: `Agentic context hop ${hop}/${PROMPT_ENHANCE_MAX_AGENTIC_HOPS}`,
            });
            const hopRes = normalizeCliModelOutput(
              await input.generateText({
                abortSignal: controller.signal,
                messages,
                tools,
                stream: true,
                onTextDelta: () => undefined,
              }),
            );
            if (controller.signal.aborted) return;
            const calls = normalizeEnhanceToolCalls(hopRes.toolCalls);
            if (calls.length === 0) {
              const candidate = hopRes.text.trim();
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
                    requestId: request.requestId,
                    type: "progress",
                    stage: "agentic_hop",
                    hop,
                    maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
                    message: `Verifying ${probe.strippedCitationCount} unconfirmed citation(s) before synthesis`,
                  });
                  messages.push({ role: "assistant", content: hopRes.text });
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
            messages.push({ role: "assistant", content: hopRes.text, toolCalls: calls });
            const primary = calls[0]!;
            const preview = extractEnhanceToolQueryPreview(primary.input);
            emit({
              requestId: request.requestId,
              type: "progress",
              stage: "agentic_hop",
              hop,
              maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              toolName: primary.name,
              ...(preview ? { query: preview } : {}),
              message: `Running ${calls.map((c) => c.name).join(", ")}`,
            });
            const outputs = await Promise.all(
              calls.map(async (tc) => ({
                tc,
                content: await runCliToolCall(request.workspacePath, tc, tracker),
              })),
            );
            if (controller.signal.aborted) return;
            for (const { tc, content } of outputs) {
              messages.push({ role: "tool", toolCallId: tc.id, toolName: tc.name, content });
            }
          }

          if (finalText) {
            emit({ requestId: request.requestId, type: "delta", text: finalText });
          } else {
            hopsUsed = PROMPT_ENHANCE_MAX_AGENTIC_HOPS;
            emit({
              requestId: request.requestId,
              type: "progress",
              stage: "drafting",
              hop: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              maxHops: PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
              message: "Streaming verified prompt synthesis",
            });
            messages.push({ role: "user", content: AGENTIC_FINAL_DRAFT_INSTRUCTION });
            let streamedChars = 0;
            const draftRes = normalizeCliModelOutput(
              await input.generateText({
                abortSignal: controller.signal,
                messages,
                stream: true,
                onTextDelta: (delta) => {
                  if (controller.signal.aborted || !delta) return;
                  streamedChars += delta.length;
                  deltas.push(delta);
                },
              }),
            );
            if (controller.signal.aborted) return;
            finalText = draftRes.text.trim();
            if (!finalText) throw new Error("The model returned an empty prompt.");
            if (streamedChars === 0)
              emit({ requestId: request.requestId, type: "delta", text: finalText });
          }
        }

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
        // done 前先 flush：delta 合并窗口里可能还压着最后一帧字符。
        deltas.flush();
        emit({ requestId: request.requestId, type: "done", text: finalText, metadata });
      } catch (error) {
        if (controller.signal.aborted) return;
        deltas.dispose();
        emit({
          message: error instanceof Error ? error.message : String(error),
          requestId: request.requestId,
          type: "error",
        });
      } finally {
        deltas.dispose();
        controllers.delete(request.requestId);
      }
    },
    cancel(requestId: string): void {
      const controller = controllers.get(requestId);
      if (!controller) return;
      controllers.delete(requestId);
      controller.abort();
      emit({ requestId, type: "error", message: "cancelled" });
    },
    onDidEnhanceEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function safeGetContextEngine(workspacePath: string) {
  try {
    return getContextEngine({ workspaceRoot: workspacePath });
  } catch {
    return null;
  }
}

function normalizeCliModelOutput(raw: string | { text: string; toolCalls?: ModelToolCall[] }): {
  text: string;
  toolCalls?: ModelToolCall[];
} {
  return typeof raw === "string" ? { text: raw } : raw;
}

async function runCliToolCall(
  workspacePath: string,
  tc: ModelToolCall,
  tracker: EnhanceEvidenceTracker,
): Promise<string> {
  const args =
    tc.input && typeof tc.input === "object" ? (tc.input as Record<string, unknown>) : {};
  const engine = safeGetContextEngine(workspacePath);
  if (!engine && tc.name !== "read_symbol_slice") {
    return "Workspace context engine is unavailable.";
  }
  try {
    switch (tc.name) {
      case "get_repo_map": {
        const focusFiles = Array.isArray(args.focus_files)
          ? args.focus_files.filter((x): x is string => typeof x === "string")
          : undefined;
        const map = await engine!.getRepoSymbolMap({
          workspacePath,
          ...(focusFiles ? { focusFiles } : {}),
          budgetTokens:
            typeof args.budget_tokens === "number"
              ? Math.max(400, Math.min(2_500, Math.floor(args.budget_tokens)))
              : PROMPT_ENHANCE_REPO_MAP_TOKENS,
        });
        return map.text || "(empty repo map)";
      }
      case "search_symbols": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return "Error: query required";
        // 修复原因：CLI runner 之前只透传 query/limit，模型给的 focus_files 排序线索被静默丢弃，
        // 同一跳 prompt 在 host 与 CLI 上召回排序不一致。这里与 host 侧同构。
        const focusFiles = Array.isArray(args.focus_files)
          ? args.focus_files.filter((x): x is string => typeof x === "string")
          : undefined;
        const res = await engine!.queryContext({
          workspacePath,
          query,
          ...(focusFiles && focusFiles.length > 0 ? { focusFiles } : {}),
          limit: typeof args.limit === "number" ? Math.min(20, Math.max(1, args.limit)) : 8,
        });
        if (res.usedVectors) tracker.usedVectors = true;
        recordEnhanceAnchorEvidence(tracker, res.items);
        return res.items.map((i) => formatEnhanceAnchor(i)).join("\n\n") || "(no hits)";
      }
      case "trace_references": {
        const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
        if (!symbol) return "Error: symbol required";
        const filePath = typeof args.file_path === "string" ? args.file_path.trim() : undefined;
        const res = await engine!.traceReferences({
          workspacePath,
          symbol,
          ...(filePath ? { filePath } : {}),
          limit: typeof args.limit === "number" ? Math.min(30, Math.max(1, args.limit)) : 16,
        });
        recordEnhanceAnchorEvidence(tracker, res.definitions);
        for (const s of res.callSites) {
          tracker.groundedFiles.add(s.filePath);
          if (s.callerSymbol) tracker.groundedSymbols.add(s.callerSymbol);
          recordEnhanceRangeEvidence(tracker, s.filePath, s.line, s.line);
          recordEnhanceUrlEvidence(tracker, s.text);
        }
        // 修复原因：CLI 输出丢了 callerSymbol，模型看不出调用点属于哪个函数，
        // 与 host 侧 `[kind in caller]` 注释格式不一致。这里对齐 host 输出结构。
        const defsText = res.definitions.map((d) => formatEnhanceAnchor(d)).join("\n");
        const sitesText = res.callSites
          .map(
            (s) =>
              `- \`${s.filePath}:${s.line}\` [${s.kind}${s.callerSymbol ? ` in ${s.callerSymbol}` : ""}] ${s.text}`,
          )
          .join("\n");
        return `Definitions:\n${defsText || "(none)"}\n\nReferences (${res.callSites.length}):\n${sitesText || "(none)"}`;
      }
      case "read_symbol_slice": {
        const fp = typeof args.file_path === "string" ? args.file_path.trim() : "";
        const root = resolve(workspacePath);
        const abs = isAbsolute(fp) ? resolve(fp) : resolve(root, fp);
        const rel = relative(root, abs);
        if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          return "Error: path outside workspace";
        }
        const raw = await readFile(abs, "utf8");
        // 修复原因：CLI 侧只按 utf8 读，二进制文件会以替换字符(NUL/和乱码)进入模型上下文，
        // 既污染证据又可能触发引用守卫。与 host 侧 readTextFile.isBinary 行为对齐。
        if (looksLikeBinaryText(raw)) {
          return `File is binary: ${rel.replace(/\\/g, "/")}`;
        }
        const lines = raw.split(/\r?\n/u);
        const start = Math.max(
          1,
          typeof args.start_line === "number" ? Math.floor(args.start_line) : 1,
        );
        const end = Math.min(
          lines.length,
          typeof args.end_line === "number"
            ? Math.min(start + 240, Math.floor(args.end_line))
            : start + 240,
        );
        const relPosix = rel.replace(/\\/g, "/");
        tracker.groundedFiles.add(relPosix);
        const numbered = lines
          .slice(start - 1, end)
          .map((line, idx) => `${start + idx}: ${line}`)
          .join("\n");
        recordEnhanceRangeEvidence(tracker, relPosix, start, end);
        recordEnhanceUrlEvidence(tracker, numbered);
        return clampEnhanceText(
          numbered,
          Math.max(SLICE_MAX_CHARS, PROMPT_ENHANCE_SNIPPET_MAX_CHARS),
        );
      }
      case "search_git_lineage": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return "Error: query required";
        // 修复原因：CLI 之前把 limit 硬编码成 3，忽略模型显式请求（host 侧默认 3、上限 6）。
        const limit =
          typeof args.limit === "number" ? Math.max(1, Math.min(6, Math.floor(args.limit))) : 3;
        const res = await engine!.queryLineage({ workspacePath, query, limit });
        tracker.lineageCommits = Math.max(tracker.lineageCommits, res.indexedCommits);
        const formatted = formatEnhanceLineage(res.items);
        for (const commit of res.items) {
          for (const file of commit.files) tracker.groundedFiles.add(file);
          for (const symbol of commit.symbols) tracker.groundedSymbols.add(symbol);
        }
        if (formatted) recordEnhanceUrlEvidence(tracker, formatted);
        return formatted ?? "(no lineage)";
      }
      default:
        return `Unsupported tool: ${tc.name}`;
    }
  } catch (error) {
    return `Tool failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * 启发式二进制判定：出现 NUL 字节，或替换字符占比过高，就按二进制处理。
 *
 * 为什么不用 mimetype：CLI 侧只有 readFile，没有 file-service 的 isBinary 元信息；
 * 这里的判定只需覆盖"绝不把乱码塞进模型上下文"这一个安全底线。
 */
function looksLikeBinaryText(raw: string): boolean {
  if (raw.length === 0) return false;
  let replacements = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    // NUL 字节是二进制文件最强的信号；U+FFFD 是 utf8 解码失败留下的替换字符。
    if (code === 0x0000) return true;
    if (code === 0xfffd) replacements += 1;
  }
  return replacements / raw.length > 0.02;
}
