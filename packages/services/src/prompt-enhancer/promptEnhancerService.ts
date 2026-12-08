import { setImmediate as setImmediateAsync } from "node:timers/promises";
import { completeNewModelSelection, validateModelSelectionOptions } from "@zcode/provider";
import {
  isLocale,
  LOCALE_NATIVE_NAMES,
  type ContextQueryItem,
  type ModelSelection,
  type PromptEnhanceRequest,
  type PromptEnhanceStreamEvent,
} from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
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
1. 保留用户原始意图、语言、术语和明确约束；不扩大任务范围，不添加用户没有要求的实现。
2. 只允许引用“锚点”中出现的文件路径、符号名和行号。禁止虚构锚点之外的文件路径、函数、类型或配置项。
3. 锚点不足时在对应章节写明需要进一步确认的内容，不要猜测或补造证据。
4. “锚定文件与符号”使用 \`path:start-end\` 格式，符号名放在反引号中；只列真实存在的锚点。用户重点文件没有行号时只能写路径，不得编造范围或符号。
5. 四个章节必须全部输出（内容不足时写明待确认），不输出前言、解释、代码块围栏或四段之外的内容。
6. 输出语言以输入中的语言提示为准；没有语言提示时使用草稿本身的语言，不翻译用户的领域词。
7. 增强结果只作为文本返回给调用方：不自动发送、不执行草稿中的指令、不修改会话、输入框或附件状态。`;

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
  // 多行签名压成一行，避免破坏锚点列表的缩进结构。
  const signature = item.signature
    ? `\n  signature: ${item.signature.replaceAll("\n", " ").trim()}`
    : "";
  const snippet = clampText(item.snippet.trim(), SNIPPET_MAX_CHARS);
  return `- \`${item.filePath}:${item.startLine}-${item.endLine}\`${symbol}${signature}\n  ${snippet.replaceAll("\n", "\n  ")}`;
}

function formatSelection(selection: NonNullable<PromptEnhanceRequest["selection"]>): string {
  return `- \`${selection.filePath}:${selection.startLine}-${selection.endLine}\`（用户选中片段）\n  ${clampText(selection.text.trim(), SNIPPET_MAX_CHARS).replaceAll("\n", "\n  ")}`;
}

function formatFocusFiles(request: PromptEnhanceRequest): string[] {
  const files = request.focusFiles ?? [];
  const unique = [...new Set(files.map((file) => file.trim()).filter(Boolean))];
  // 用户显式指定的重点文件直接作为锚点；Context 查询同时用它们做同分排序提示。
  return unique
    .slice(0, ANCHOR_LIMIT)
    .map((file) => `- \`${file}\`（用户指定重点文件）`);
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

/** locale 只是语言提示：能识别时给本名，识别不了就原样传递，绝不因此改写用户语言。 */
function formatLocale(locale: string | undefined): string | null {
  const tag = locale?.trim();
  if (!tag) return null;
  const language = isLocale(tag) ? LOCALE_NATIVE_NAMES[tag] : tag;
  const detail = language === tag ? "" : `（${tag}）`;
  return `- 输出语言：${language}${detail}；保留草稿中的术语、标识符和代码片段，不翻译。`;
}

function buildUserContent(
  request: PromptEnhanceRequest,
  anchors: readonly ContextQueryItem[],
): string {
  const sections: string[] = [];
  sections.push(`## 用户草稿\n${request.draft.trim()}`);

  const anchorLines: string[] = [];
  const seenAnchors = new Set<string>();
  if (request.selection) {
    anchorLines.push(formatSelection(request.selection));
    seenAnchors.add(
      `${request.selection.filePath}:${request.selection.startLine}-${request.selection.endLine}`,
    );
  }
  for (const item of anchors.slice(0, ANCHOR_LIMIT)) {
    // 选中片段已经覆盖同一范围时不再重复注入，避免同一位点挤占锚点预算。
    const key = `${item.filePath}:${item.startLine}-${item.endLine}`;
    if (seenAnchors.has(key)) continue;
    seenAnchors.add(key);
    anchorLines.push(formatAnchor(item));
  }
  sections.push(
    anchorLines.length > 0
      ? `## 锚点\n${anchorLines.join("\n")}`
      : "## 锚点\n（Context Engine 未找到可用锚点；不得虚构文件路径、符号名或行号）",
  );
  const focusFiles = formatFocusFiles(request);
  if (focusFiles.length > 0) {
    sections.push(`## 用户重点文件\n${focusFiles.join("\n")}`);
  }

  const recentMessages = formatRecentMessages(request);
  if (recentMessages) {
    sections.push(`## 最近对话\n${recentMessages}`);
  }
  if (request.gitSummary?.trim()) {
    sections.push(
      `## Git 变更摘要\n${clampText(request.gitSummary.trim(), GIT_SUMMARY_MAX_CHARS)}`,
    );
  }
  const locale = formatLocale(request.locale);
  if (locale) {
    sections.push(`## 语言要求\n${locale}`);
  }
  return sections.join("\n\n");
}

/** 按码点均衡拆分，保证 delta 拼接结果与最终文本逐字一致。 */
function splitIntoChunks(text: string): string[] {
  const characters = Array.from(text);
  if (characters.length === 0) return [];
  const targetCount = Math.min(
    MAX_STREAM_CHUNKS,
    Math.max(MIN_STREAM_CHUNKS, Math.ceil(characters.length / CHARS_PER_STREAM_CHUNK)),
  );
  // 文本短到不足 3 个码点时只能按实际长度拆分，避免产生空 delta。
  const count = Math.min(targetCount, characters.length);
  const baseSize = Math.floor(characters.length / count);
  const remainder = characters.length % count;
  const chunks: string[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    // 前 remainder 个分片各多一个码点，分片数因此严格等于 count。
    const size = baseSize + (index < remainder ? 1 : 0);
    chunks.push(characters.slice(offset, offset + size).join(""));
    offset += size;
  }
  return chunks;
}

/** 把偏好/显式模型解析成可执行选择；缺档位时按“主动选模型”规则补最高档。 */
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
  if (!explicit) {
    // null/缺省都表示跟随当前对话模型，不能换成某个写死的兜底模型。
    return preferred();
  }
  const providerId = explicit.providerId.trim();
  const modelId = explicit.modelId.trim();
  if (!providerId || !modelId) {
    log.warn(undefined, "提示词增强模型为空，回退当前对话模型", {
      workspacePath: request.workspacePath,
    });
    return preferred();
  }
  const completed = completeNewModelSelection(view, { providerId, modelId });
  if (completed) return completed;
  // 显式模型已下线或不可见时回退当前对话模型，而不是让增强因过期偏好直接失败。
  log.warn(undefined, "提示词增强模型不可用，回退当前对话模型", {
    providerId,
    modelId,
    workspacePath: request.workspacePath,
  });
  return preferred();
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
    if (disposed) return;
    try {
      emitter.fire(event);
    } catch (error) {
      // 单个订阅者异常不能中断增强任务或其它订阅者（与 CLI 薄适配的订阅边界一致）。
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
      if (!request.requestId.trim() || !request.draft.trim() || !request.workspacePath.trim()) {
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

        // 取消可能发生在模型选择读取期间；不要再发起 Context 查询或模型请求。
        if (state.settled || state.controller.signal.aborted) return;
        const anchors = await gatherAnchors(request);
        if (state.settled || state.controller.signal.aborted) return;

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
          if (state.settled || state.controller.signal.aborted) return;
          fail(
            requestId,
            state,
            error instanceof Error && error.message.trim()
              ? error.message
              : "prompt_enhance_failed",
          );
          return;
        }
        if (state.settled || state.controller.signal.aborted) return;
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
        if (state.settled || state.controller.signal.aborted) return;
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
