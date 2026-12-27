import { randomUUID } from "node:crypto";
import type {
  PromptEnhanceExternalEvidenceProvider,
  PromptEnhanceExternalRetrievalStatus,
  PromptEnhanceRequest,
  PromptEnhanceResultMetadata,
  PromptEnhanceStreamEvent,
  ZCodeWorkspaceModelMessage,
  ZCodeWorkspaceModelTool,
  ZCodeWorkspaceModelToolCall,
} from "@zcode/shared";
import {
  AGENTIC_ENHANCE_CONTEXT_TOOLS,
  AGENTIC_EXPLORE_SYSTEM_INSTRUCTION,
  AGENTIC_FINAL_DRAFT_INSTRUCTION,
  FAST_ENHANCE_SYSTEM_INSTRUCTION,
  PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
  buildEnhanceCitationRecoveryInstruction,
  collectUsedExternalSources,
  createEnhanceDeltaCoalescer,
  extractEnhanceToolQueryPreview,
  formatPromptEnhanceIndexFallback,
  guardEnhanceCitations,
  normalizeEnhanceToolCalls,
  normalizeExternalSources,
  retrieveExternalEvidence,
  type EnhanceDeltaCoalescer,
} from "./promptEnhancerCore.js";
import {
  compileEnhanceEvidence,
  isEnhanceWorkspacePath,
  probeEnhanceIndex,
  snapshotEnhanceRequest,
  type EnhanceEvidencePorts,
} from "./promptEnhancerEvidence.js";

type Progress = Omit<Extract<PromptEnhanceStreamEvent, { type: "progress" }>, "type" | "requestId">;
type Listener = (event: PromptEnhanceStreamEvent) => void;
type ModelResult = { text: string; toolCalls?: ZCodeWorkspaceModelToolCall[]; finishReason?: string };

interface RunPorts extends EnhanceEvidencePorts {
  generate(input: {
    messages: ZCodeWorkspaceModelMessage[];
    tools?: ZCodeWorkspaceModelTool[];
    onDelta(text: string): void;
  }): Promise<string | ModelResult>;
}

interface RunnerOptions {
  /** 每次只解析一次目标和模型，后续跳不能改用当前活动工作区、当前连接或另一个引擎。 */
  prepare(request: PromptEnhanceRequest, signal: AbortSignal): RunPorts | Promise<RunPorts>;
  externalEvidenceProvider?: PromptEnhanceExternalEvidenceProvider;
  externalEvidenceTimeoutMs?: number;
  formatError(error: unknown): string;
  onListenerError?(type: PromptEnhanceStreamEvent["type"]): void;
}

interface Run {
  controller: AbortController;
  deltas: EnhanceDeltaCoalescer;
  progress(details: Progress): void;
}

class EnhanceFailure extends Error {}
const METADATA_LIMIT = 24;

async function generatePrompt(
  options: RunnerOptions, request: PromptEnhanceRequest, run: Run, startedAt: number,
): Promise<{ text: string; metadata: PromptEnhanceResultMetadata }> {
  const { signal } = run.controller;
  const { progress } = run;
  signal.throwIfAborted();
  const ports = await options.prepare(request, signal);
  signal.throwIfAborted();
  progress({ stage: "collecting_context", message: "Checking workspace index availability" });
  let initial = await probeEnhanceIndex(ports, signal);
  signal.throwIfAborted();
  let retrievalStatus: PromptEnhanceExternalRetrievalStatus | undefined;
  let sources = normalizeExternalSources(request.externalSources);
  if (request.externalRetrieval?.enabled) {
    progress({ stage: "retrieving", message: "Retrieving external evidence" });
    const retrieval = await retrieveExternalEvidence({
      provider: options.externalEvidenceProvider, timeoutMs: options.externalEvidenceTimeoutMs,
      request: structuredClone(request), workspacePath: request.workspacePath, signal,
    });
    signal.throwIfAborted();
    retrievalStatus = retrieval.status;
    sources = normalizeExternalSources([...sources, ...retrieval.sources]);
    if (retrieval.status !== "used") {
      progress({ stage: "retrieving", message: `External evidence retrieval ${retrieval.status}; continuing with local context` });
    }
    // 修复原因（2026-12-27）：等待外部资料会跨过关开点。发送草稿前重新核对原代，不能把新代当作重试目标。
    if (initial !== "index_disabled" && initial !== "unavailable") {
      initial = await probeEnhanceIndex(ports, signal);
    }
  }
  request.externalSources = sources;
  const externalSourceNonce = sources.length ? randomUUID() : undefined;
  const evidence = await compileEnhanceEvidence(request, ports, initial, externalSourceNonce, signal);
  signal.throwIfAborted();
  const { strategy } = evidence;
  let status = evidence.tracker.indexStatus;
  if (status) {
    progress({ stage: "collecting_context", message: formatPromptEnhanceIndexFallback(status) });
  } else if (!evidence.anchorCount) {
    progress({ stage: "collecting_context", message: "No indexed matches for this query; empty results are not evidence of absence." });
  }
  if (evidence.canRead && evidence.anchorCount) {
    progress({ stage: "retrieving", message: "Sending anchor manifest; function bodies load on demand via read_symbol_slice" });
  }
  const messages: ZCodeWorkspaceModelMessage[] = [
    { role: "system", content: strategy === "fast" ? FAST_ENHANCE_SYSTEM_INSTRUCTION : AGENTIC_EXPLORE_SYSTEM_INSTRUCTION },
    { role: "user", content: evidence.seed() },
  ];
  const guard = (text: string) => guardEnhanceCitations({ text, tracker: evidence.tracker, request, externalSourceNonce });
  const reflectFallback = (): boolean => {
    if (!evidence.tracker.indexStatus || status === evidence.tracker.indexStatus) return false;
    status = evidence.tracker.indexStatus;
    const fallback = formatPromptEnhanceIndexFallback(status);
    progress({ stage: "retrieving", message: fallback });
    // 撤权不能只替换工具正文：模型复述、查询参数、补读提示也可能原样携带旧路径和符号。
    // 直读失败的参数和错误也可能回显旧清单路径。只保留确有可见行的直读，ID 只在本跳配对。
    messages[1] = { role: "user", content: evidence.seed() };
    const verifiedReads = new Set<string>();
    for (const message of messages.splice(2)) {
      if (message.role === "assistant" && message.toolCalls) {
        verifiedReads.clear();
        const toolCalls = message.toolCalls.map((call) => {
          // 只投影配对字段；CLI 的原始调用还可携带旧模型回复的不透明回放数据。
          const verified = evidence.replayDirectRead(call);
          if (!verified) return { id: call.id, name: call.name, input: {} };
          verifiedReads.add(call.id);
          return verified;
        });
        messages.push({ role: "assistant", content: "", toolCalls });
      } else if (message.role === "tool") {
        messages.push(verifiedReads.has(message.toolCallId) ? message : { ...message, content: fallback });
      }
    }
    return true;
  };
  // 修复原因（2026-12-27）：末帧后的任何降级通知都可能同步撤权，不能只在 partial 后复核。
  // 仅严格降级才会再次通知；状态不变或已禁用即停，不等待恢复、不重发生成请求。
  const revalidate = async (): Promise<boolean> => {
    let changed = false;
    do {
      await evidence.revalidate();
      signal.throwIfAborted();
      if (!reflectFallback()) return changed;
      changed = true;
    } while (status !== "index_disabled");
    return changed;
  };
  let streamed = false;
  const generate = async (explore: boolean): Promise<ModelResult> => {
    // 进度回调、纯直读和最后一跳的准备都可能跨过撤权点，必须在唯一的生成入口重新准入。
    await revalidate();
    signal.throwIfAborted();
    if (!explore && strategy === "agentic") {
      messages.push({ role: "user", content: status
        ? `Index status: ${status}. Index matches are leads only; leave unverified facts unverified.\n${AGENTIC_FINAL_DRAFT_INSTRUCTION}`
        : AGENTIC_FINAL_DRAFT_INSTRUCTION });
    }
    let accepting = !explore;
    try {
      // 生成器拿到独立副本；旧跳的回调和消息引用均无权改写下一跳的上下文或预览。
      const raw = await ports.generate({
        messages: structuredClone(messages),
        ...(explore ? { tools: structuredClone([...AGENTIC_ENHANCE_CONTEXT_TOOLS]) } : {}),
        onDelta(text) {
          if (!accepting || signal.aborted || !text) return;
          streamed = true;
          run.deltas.push(text);
        },
      });
      signal.throwIfAborted();
      if (typeof raw === "string") return { text: raw };
      // 工具说明、被截断的半稿以及中断前的预览都不能充当权威终稿。旧端完整字符串仍兼容。
      const reason = raw.finishReason?.trim().toLowerCase();
      if (reason && /^(?:length|max[_-]?(?:output[_-]?)?tokens|content[_-]?filter|error|aborted|cancelled|incomplete)$/u.test(reason)) {
        throw new EnhanceFailure("prompt_enhance_failed");
      }
      if ((!explore && raw.toolCalls?.length) || (reason && /^tool[_-]?(?:calls?|use)$/u.test(reason) && !raw.toolCalls?.length)) {
        throw new EnhanceFailure("prompt_enhance_failed");
      }
      return { ...raw, text: raw.text ?? "" };
    } finally {
      accepting = false;
    }
  };

  let finalText = "";
  let hopsUsed = 0;
  const maxHops = PROMPT_ENHANCE_MAX_AGENTIC_HOPS;
  if (strategy === "agentic") {
    let recovered = false;
    for (let hop = 1; hop < maxHops; hop += 1) {
      hopsUsed = hop;
      progress({ stage: "agentic_hop", hop, maxHops, message: `Agentic context hop ${hop}/${maxHops}` });
      const result = await generate(true);
      signal.throwIfAborted();
      const calls = normalizeEnhanceToolCalls(result.toolCalls);
      if (!calls.length) {
        // 全部被拒绝的工具调用不是模型宣布完成；留一次无工具合成，不把解释文字交给输入框。
        if (result.toolCalls?.length) break;
        const candidate = result.text.trim();
        const changed = await revalidate();
        signal.throwIfAborted();
        // 本跳生成期间失权时，不能再把基于旧索引的候选稿或补读路径回传给模型。
        if (!changed && !recovered && hop < maxHops - 1 && candidate && (evidence.canRead || !status)) {
          const probe = guard(candidate);
          if (probe.strippedCitations.length) {
            recovered = true;
            progress({ stage: "agentic_hop", hop, maxHops,
              message: `Verifying ${probe.strippedCitationCount} unconfirmed citation(s) before synthesis` });
            messages.push({ role: "assistant", content: result.text });
            messages.push({ role: "user", content: buildEnhanceCitationRecoveryInstruction(probe.strippedCitations) });
            continue;
          }
        }
        finalText = candidate;
        break;
      }
      messages.push({ role: "assistant", content: result.text, toolCalls: calls });
      const primary = calls[0]!;
      progress({
        stage: "agentic_hop", hop, maxHops, toolName: primary.name,
        query: extractEnhanceToolQueryPreview(primary.input), message: `Running ${calls.map((call) => call.name).join(", ")}`,
      });
      const outputs = await evidence.tools(calls);
      signal.throwIfAborted();
      reflectFallback();
      for (const [i, call] of calls.entries()) {
        messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: outputs[i]! });
      }
    }
    if (!finalText) {
      hopsUsed += 1;
      progress({ stage: "drafting", hop: hopsUsed, maxHops, message: "Streaming verified prompt synthesis" });
    }
  } else {
    progress({ stage: "drafting", message: "Streaming enhanced prompt" });
  }
  if (!finalText) {
    finalText = (await generate(false)).text.trim();
    signal.throwIfAborted();
    await revalidate();
    signal.throwIfAborted();
  }
  let guarded = guard(finalText);
  if (!guarded.text.trim()) throw new EnhanceFailure("prompt_enhance_empty");
  // 旧生成端没有真流，或探索跳直接产出终稿时，只补发一帧守卫后的正文，不伪造逐字流。
  if (!streamed) run.deltas.push(guarded.text.trim());
  // 修复原因（2026-12-27）：末帧监听器可同步撤权或取消。只按原候选重裁，不能把预览当新证据或二次剥离计数。
  run.deltas.flush();
  signal.throwIfAborted();
  if (await revalidate()) guarded = guard(finalText);
  signal.throwIfAborted();
  const text = guarded.text.trim();
  if (!text) throw new EnhanceFailure("prompt_enhance_empty");
  const used = collectUsedExternalSources(text, sources);
  const { tracker } = evidence;
  const metadata: PromptEnhanceResultMetadata = {
    strategy, hopsUsed,
    groundedFiles: [...tracker.groundedFiles].slice(0, METADATA_LIMIT),
    groundedSymbols: [...tracker.groundedSymbols].slice(0, METADATA_LIMIT),
    lineageCommits: tracker.lineageCommits,
    usedLiveDiff: tracker.usedLiveDiff, usedVectors: tracker.usedVectors,
    ...(tracker.usedRerank !== undefined ? { usedRerank: tracker.usedRerank } : {}),
    ...(tracker.usedCochange ? { usedCochange: true } : {}),
    // 只有缺字段才代表旧端未知；守卫没有剥离引用时显式写零。
    strippedCitationCount: guarded.strippedCitationCount,
    strippedExternalUrlCount: guarded.strippedExternalUrlCount,
    usedExternalSources: used.length > 0,
    ...(used.length ? { externalSources: used.map(({ url, title }) => title ? { url, title } : { url }) } : {}),
    ...(retrievalStatus ? { externalRetrievalStatus: retrievalStatus } : {}),
    ...(tracker.indexStatus ? { indexStatus: tracker.indexStatus } : {}),
    durationMs: Date.now() - startedAt,
  };
  return { text, metadata };
}

/**
 * Desktop/Web 与 CLI/TUI 都是实时交付，不持久化、不重放。
 * 草稿快照 → requestId + Run 对象独占 → 编译 → 生成 → 守卫 → flush → 单次终态。
 * 取消先 abort 原代并停止合帧，再释放 owner，最后广播；旧异步结果只认原对象，绝不按 id 清理新代。
 */
export function createPromptEnhanceRunner(options: RunnerOptions) {
  const listeners = new Map<Listener, symbol>();
  const active = new Map<string, Run>();
  let disposed = false;
  const deliveries: Array<() => void> = [];
  let notifying: { requestId: string; owner?: Run } | undefined;
  const emit = (event: PromptEnhanceStreamEvent) => {
    if (disposed) return;
    const frame = { requestId: event.requestId, owner: active.get(event.requestId) };
    // 固定本帧接收者。同步取消并复用 id 时，所有订阅者先看到旧终态，再看到新 started。
    for (const [listener, subscription] of listeners) {
      deliveries.push(() => {
        if (listeners.get(listener) !== subscription) return;
        // 修复原因（2026-12-27）：前一监听器可同步取消并复用请求号，剩余预览和进度不能交给后继请求。
        if ((event.type === "delta" || event.type === "progress") && active.get(frame.requestId) !== frame.owner) return;
        notifying = frame;
        try {
          listener(event);
        } catch {
          options.onListenerError?.(event.type);
        } finally {
          notifying = undefined;
        }
      });
    }
    if (notifying) return;
    try {
      for (const deliver of deliveries) {
        if (disposed) break;
        deliver();
      }
    } finally {
      deliveries.length = 0;
    }
  };
  const fail = (requestId: string, owner: Run, message: string) => {
    if (active.get(requestId) !== owner || owner.controller.signal.aborted) return;
    owner.controller.abort();
    owner.deltas.dispose();
    if (active.get(requestId) !== owner) return;
    active.delete(requestId);
    emit({ requestId, type: "error", message });
  };
  return {
    subscribe(listener: Listener): () => void {
      // 同一回调只占一个槽；订阅代独立，旧退订句柄和已排队帧都不能作用于新注册。
      const subscription = Symbol();
      if (!disposed) listeners.set(listener, subscription);
      return () => {
        if (listeners.get(listener) === subscription) listeners.delete(listener);
      };
    },
    async enhance(input: PromptEnhanceRequest): Promise<void> {
      const startedAt = Date.now();
      const { requestId } = input;
      if (disposed) throw new Error("prompt_enhance_service_unavailable");
      if (active.has(requestId)) throw new Error("prompt_enhance_duplicate_request");
      if (!requestId?.trim() || !input.draft?.trim() || !input.workspacePath?.trim() || !isEnhanceWorkspacePath(input.workspacePath)) {
        emit({ requestId, type: "error", message: "prompt_enhance_invalid_request" });
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      const owns = (): boolean => !disposed && !signal.aborted && active.get(requestId) === owner;
      const owner: Run = {
        controller,
        deltas: createEnhanceDeltaCoalescer({ emit: (text) => {
          if (owns()) emit({ requestId, type: "delta", text });
        } }),
        progress(details) {
          signal.throwIfAborted();
          emit({ requestId, type: "progress", ...details });
          // 进度监听器可同步取消；不得再启动下一项模型、文件或索引请求。
          signal.throwIfAborted();
        },
      };
      active.set(requestId, owner);
      // 共享引擎和旧模型未必支持单请求中止；只释放本次等待，不停止整库，仍接住旧任务的迟到 reject。
      const { promise: aborted, resolve: release } = Promise.withResolvers<void>();
      const onAbort = () => release();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const request = snapshotEnhanceRequest(input);
        emit({ requestId, type: "started" });
        if (notifying) await Promise.resolve();
        if (!owns()) return;
        const result = await Promise.race([generatePrompt(options, request, owner, startedAt), aborted]);
        if (!result || !owns()) return; // 末帧及其后置复核期间也可能取消并复用 id。
        active.delete(requestId);
        emit({ requestId, type: "done", ...result });
      } catch (error) {
        if (owns()) fail(requestId, owner, error instanceof EnhanceFailure ? error.message : options.formatError(error));
      } finally {
        signal.removeEventListener("abort", onAbort);
        owner.deltas.dispose();
      }
    },
    cancel(requestId: string) {
      const owner = active.get(requestId);
      if (disposed || !owner || (notifying?.requestId === requestId && notifying.owner !== owner)) return;
      fail(requestId, owner, "cancelled");
    },
    dispose() {
      disposed = true;
      for (const owner of active.values()) {
        owner.controller.abort();
        owner.deltas.dispose();
      }
      active.clear();
      listeners.clear();
    },
  };
}
