import { setImmediate as setImmediateAsync } from "node:timers/promises";
import { completeNewModelSelection } from "@zcode/provider";
import type { ModelSelection } from "@zcode/shared";
import type { PromptEnhanceRequest, PromptEnhanceStreamEvent } from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
import type { ContextQueryItem } from "@zcode/shared";
import type { IContextService } from "#src/context/context.js";
import type {
  IModelSelectionService,
  ModelSelectionView,
} from "#src/model-provider/providerFacadeServices.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IPromptEnhancerService } from "./promptEnhancer.js";

const log = createServiceLogger("prompt-enhancer");

/** Context Engine 返回给增强器的锚点上限；再多只会挤占草稿本身。 */
const ANCHOR_LIMIT = 8;
const SNIPPET_MAX_CHARS = 1_200;
const RECENT_MESSAGE_MAX_CHARS = 2_000;
const GIT_SUMMARY_MAX_CHARS = 4_000;
/** 最终文本拆成 3-6 个 delta，避免一次性覆盖输入框时丢失流式语义。 */
const MIN_STREAM_CHUNKS = 3;
const MAX_STREAM_CHUNKS = 6;
const CHARS_PER_STREAM_CHUNK = 320;
/** 没有可用模型时给用户可读的原因，而不是内部错误码。 */
const NO_MODEL_MESSAGE =
  "No model is available for prompt enhancement. Select a model in chat settings first.";

const SYSTEM_INSTRUCTION = `你是 ZCode 的提示词增强器。把用户草稿改写为可直接执行的开发任务规格。

必须严格输出以下四个二级标题，标题文字和顺序不可更改：
## 核心目标
## 锚定文件与符号
## 既有架构约束
## 关键边界条件

规则：
1. 保留用户原始意图、语言和必要的领域词；不扩大任务范围，不添加用户没有要求的实现。
2. 只允许引用“锚点”中出现的文件路径、符号名和行号。禁止虚构锚点之外的文件路径、函数、类型或配置项。
3. 锚点不足时在对应章节写明需要进一步确认的内容，不要猜测或补造证据。
4. “锚定文件与符号”使用 \`path:start-end\` 格式，符号名放在反引号中；只列真实存在的锚点。
5. 不输出前言、解释、代码块围栏或四段之外的内容。`;

type ActiveEnhancement = {
  controller: AbortController;
  settled: boolean;
};

export interface PromptEnhancerTextGenerator {
  generateText(input: {
    workspacePath: string;
    selection: ModelSelection;
    messages: readonly { role: "system" | "user"; content: string }[];
    signal: AbortSignal;
  }): Promise<string>;
}

export interface CreatePromptEnhancerServiceOptions {
  contextService: Pick<IContextService, "query">;
  modelSelection: Pick<IModelSelectionService, "getView">;
  textGenerator: PromptEnhancerTextGenerator;
}

export interface PromptEnhancerService extends IPromptEnhancerService {
  /** 取消所有在途请求并释放事件监听；由 Host 的 dispose 生命周期调用。 */
  dispose(): void;
}

function clampText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n…（截断）`;
}

function formatAnchor(item: ContextQueryItem): string {
  const symbol = item.symbolName ? ` \`${item.symbolName}\`` : "";
  const signature = item.signature ? `\n  signature: ${item.signature}` : "";
  const snippet = clampText(item.snippet.trim(), SNIPPET_MAX_CHARS);
  return `- \`${item.filePath}:${item.startLine}-${item.endLine}\`${symbol}${signature}\n  ${snippet.replaceAll("\n", "\n  ")}`;
}

function formatSelection(request: PromptEnhanceRequest): string | null {
  const selection = request.selection;
  if (!selection) return null;
  return `- \`${selection.filePath}:${selection.startLine}-${selection.endLine}\`（用户选中片段）\n  ${clampText(selection.text.trim(), SNIPPET_MAX_CHARS).replaceAll("\n", "\n  ")}`;
}

function formatRecentMessages(request: PromptEnhanceRequest): string | null {
  const messages = request.recentMessages ?? [];
  if (messages.length === 0) return null;
  return messages
    .map(
      (message) =>
        `[${message.role}]\n${clampText(message.text.trim(), RECENT_MESSAGE_MAX_CHARS)}`,
    )
    .join("\n\n");
}

function buildUserContent(
  request: PromptEnhanceRequest,
  anchors: readonly ContextQueryItem[],
): string {
  const sections: string[] = [];
  sections.push(`## 用户草稿\n${request.draft.trim()}`);
  const selection = formatSelection(request);
  const anchorLines = [
    ...(selection ? [selection] : []),
    ...anchors.slice(0, ANCHOR_LIMIT).map(formatAnchor),
  ];
  sections.push(
    anchorLines.length > 0
      ? `## 锚点\n${anchorLines.join("\n")}`
      : "## 锚点\n（Context Engine 未找到可用锚点；不得虚构文件路径或符号名）",
  );
  const recentMessages = formatRecentMessages(request);
  if (recentMessages) {
    sections.push(`## 最近对话\n${recentMessages}`);
  }
  if (request.gitSummary?.trim()) {
    sections.push(`## Git 变更摘要\n${clampText(request.gitSummary.trim(), GIT_SUMMARY_MAX_CHARS)}`);
  }
  if (request.locale?.trim()) {
    sections.push(`## 输出语言\n使用 ${request.locale.trim()} 对应的自然语言写作。`);
  }
  return sections.join("\n\n");
}

/** 按码点均衡拆分，保证 delta 拼接结果与最终文本逐字一致。 */
function splitIntoChunks(text: string): string[] {
  const characters = Array.from(text);
  const count = Math.min(
    MAX_STREAM_CHUNKS,
    Math.max(MIN_STREAM_CHUNKS, Math.ceil(characters.length / CHARS_PER_STREAM_CHUNK)),
  );
  const chunkSize = Math.max(1, Math.ceil(characters.length / count));
  const chunks: string[] = [];
  for (let start = 0; start < characters.length; start += chunkSize) {
    chunks.push(characters.slice(start, start + chunkSize).join(""));
  }
  return chunks;
}

function resolveSelection(
  request: PromptEnhanceRequest,
  view: ModelSelectionView,
): ModelSelection | null {
  if (!request.enhancerModel) {
    return view.preferredSelection ?? null;
  }
  const { providerId, modelId } = request.enhancerModel;
  if (!providerId.trim() || !modelId.trim()) return null;
  const provider = view.providers.find((item) => item.providerId === providerId);
  const model = provider?.models.find((item) => item.modelId === modelId);
  if (!provider || !model || provider.config.visibility === "hidden") return null;
  return completeNewModelSelection(view, { providerId, modelId }) ?? { providerId, modelId };
}

/**
 * 基于 Context Engine 锚点把草稿改写为结构化执行规格。
 *
 * 模型调用复用 Host 现有 `generateWorkspaceText`；当前没有 token 级流式协议，
 * 因此把最终文本按有界分片作为 delta 发出，再发权威 done。
 */
export function createPromptEnhancerService(
  options: CreatePromptEnhancerServiceOptions,
): PromptEnhancerService {
  const emitter = new Emitter<PromptEnhanceStreamEvent>();
  const active = new Map<string, ActiveEnhancement>();
  let disposed = false;

  const emit = (event: PromptEnhanceStreamEvent): void => {
    if (!disposed) emitter.fire(event);
  };

  const fail = (requestId: string, state: ActiveEnhancement, message: string): void => {
    if (state.settled) return;
    state.settled = true;
    active.delete(requestId);
    emit({ requestId, type: "error", message });
  };

  const finish = (requestId: string, state: ActiveEnhancement, text: string): void => {
    if (state.settled) return;
    state.settled = true;
    active.delete(requestId);
    emit({ requestId, type: "done", text });
  };

  const gatherAnchors = async (request: PromptEnhanceRequest): Promise<ContextQueryItem[]> => {
    const query = request.draft.trim();
    if (!query) return [];
    try {
      const result = await options.contextService.query({
        workspacePath: request.workspacePath,
        query,
        limit: ANCHOR_LIMIT,
        ...(request.focusFiles && request.focusFiles.length > 0
          ? { focusFiles: request.focusFiles }
          : {}),
      });
      return result.items.slice(0, ANCHOR_LIMIT);
    } catch (error) {
      // 锚点是增强质量增益，不是前置条件；索引不可用时仍允许只基于草稿增强。
      log.warn(undefined, "收集提示词增强锚点失败", {
        workspacePath: request.workspacePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };

  return {
    onDidEnhanceEvent: emitter.event,

    async enhance(request: PromptEnhanceRequest): Promise<void> {
      const requestId = request.requestId;
      if (disposed) {
        emit({ requestId, type: "error", message: "prompt_enhance_unavailable" });
        return;
      }
      if (active.has(requestId)) {
        emit({ requestId, type: "error", message: "prompt_enhance_duplicate_request" });
        return;
      }
      if (!request.draft.trim() || !request.workspacePath.trim()) {
        emit({ requestId, type: "error", message: "prompt_enhance_invalid_request" });
        return;
      }

      const state: ActiveEnhancement = { controller: new AbortController(), settled: false };
      active.set(requestId, state);
      // 先发 started，调用方的输入框状态机据此进入 streaming。
      emit({ requestId, type: "started" });

      try {
        let view: ModelSelectionView;
        try {
          view = await options.modelSelection.getView();
        } catch (error) {
          fail(
            requestId,
            state,
            error instanceof Error && error.message.trim()
              ? error.message
              : NO_MODEL_MESSAGE,
          );
          return;
        }
        if (state.settled) return;
        const selection = resolveSelection(request, view);
        if (!selection) {
          fail(requestId, state, NO_MODEL_MESSAGE);
          return;
        }

        const anchors = await gatherAnchors(request);
        if (state.settled) return;

        let text: string;
        try {
          text = (
            await options.textGenerator.generateText({
              workspacePath: request.workspacePath,
              selection,
              messages: [
                { role: "system", content: SYSTEM_INSTRUCTION },
                { role: "user", content: buildUserContent(request, anchors) },
              ],
              signal: state.controller.signal,
            })
          ).trim();
        } catch (error) {
          // cancel() 已先发出 cancelled 错误；这里不能覆盖成底层 AbortError 文案。
          if (state.settled) return;
          fail(
            requestId,
            state,
            error instanceof Error && error.message.trim()
              ? error.message
              : "prompt_enhance_failed",
          );
          return;
        }
        if (state.settled) return;
        if (!text) {
          fail(requestId, state, "prompt_enhance_empty");
          return;
        }

        for (const chunk of splitIntoChunks(text)) {
          if (state.settled || state.controller.signal.aborted) return;
          emit({ requestId, type: "delta", text: chunk });
          // 每个分片让出一个事件循环，保证 RPC 按序刷新输入框；分片数有界，不制造长延迟。
          await setImmediateAsync();
        }
        finish(requestId, state, text);
      } catch (error) {
        if (state.settled) return;
        fail(
          requestId,
          state,
          error instanceof Error && error.message.trim()
            ? error.message
            : "prompt_enhance_failed",
        );
      }
    },

    cancel(requestId: string): void {
      const state = active.get(requestId);
      if (!state) return;
      state.settled = true;
      active.delete(requestId);
      state.controller.abort();
      emit({ requestId, type: "error", message: "cancelled" });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const state of active.values()) {
        state.settled = true;
        state.controller.abort();
      }
      active.clear();
      emitter.dispose();
    },
  };
}
