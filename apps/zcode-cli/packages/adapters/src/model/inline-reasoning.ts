import type { ModelStreamEvent } from "@zcode/contracts";

// ============================================================
// 内联 think 标签的 reasoning 归一化
// ============================================================
// 修复原因：部分网关（DeepSeek/Qwen 的第三方兼容层）不把思考放进 reasoning_content /
// thinking block，而是直接写进正文（开标签 + 思考 + 闭标签）。原样透传会让思考内容出现在
// 用户可见正文里，也会被当成工具调用前的正文。这里把“回复开头”的 think 块拆成 reasoning 事件；
// 只有开头（可带空白）才算，正文中间出现的同样文本按普通文本处理，避免误伤。

const OPEN_TAG_NAME = "think";
const CLOSE_TAG = "</" + OPEN_TAG_NAME + ">";
const OPEN_TAG_PATTERN = new RegExp(`^\\s*<${OPEN_TAG_NAME}\\s*>`);
const REASONING_BLOCK_ID = "inline-thinking";
// 等待闭标签时只保留可能的半个标签，其余 reasoning 立即发出，内存有界。
const CLOSE_TAG_TAIL_LENGTH = CLOSE_TAG.length - 1;
// 开头只有空白、始终等不到标签时的缓冲上限：超过就按普通正文发出，避免无限等待。
const MAX_LEADING_WHITESPACE = 4096;

type InlineReasoningMode = "pending" | "text" | "reasoning" | "dropping" | "done";

type TextStartEvent = Extract<ModelStreamEvent, { type: "text_start" }>;
type TextProviderReplay = Extract<ModelStreamEvent, { type: "text_delta" }>["providerReplay"];
type TextStreamEvent = Extract<
  ModelStreamEvent,
  { type: "text_start" } | { type: "text_delta" } | { type: "text_end" }
>;

export interface InlineReasoningFilterOptions {
  /**
   * provider 已经通过 reasoning_content / thinking block 提供过推理通道。
   * 此时正文里的 think 块是重复内容：丢弃块内容，不再生成第二份 reasoning。
   */
  hasProviderReasoning: () => boolean;
}

/**
 * 非流式正文拆分：返回拆出的正文与思考文本。没有 think 标签时返回 undefined。
 * 未闭合的开标签按“被截断的思考”处理，整段归入 reasoning，避免泄漏到正文。
 */
export function splitInlineReasoningText(
  text: string,
): { reasoning?: string; text: string } | undefined {
  const open = OPEN_TAG_PATTERN.exec(text);
  if (open) {
    const body = text.slice(open[0].length);
    const closeIndex = body.indexOf(CLOSE_TAG);
    if (closeIndex < 0) {
      return body.length > 0 ? { reasoning: body, text: "" } : undefined;
    }
    const reasoning = body.slice(0, closeIndex);
    const rest = body.slice(closeIndex + CLOSE_TAG.length);
    return { ...(reasoning.length > 0 ? { reasoning } : {}), text: rest };
  }

  // 只有闭标签：上游剥掉了开标签，仍然不能把标签本身当正文输出。
  const strayClose = new RegExp(`^\\s*</${OPEN_TAG_NAME}\\s*>\\s*`).exec(text);
  if (strayClose) {
    return { text: text.slice(strayClose[0].length) };
  }
  return undefined;
}

/**
 * 流式正文过滤器：处理被 chunk 切开的内联 think 标签，输出 reasoning_start/delta/end，
 * 正文事件保持原有 id / providerReplay。只在 assistant 回复开头生效。
 */
export class InlineReasoningStreamFilter {
  private buffer = "";
  private currentTextId = "";
  private currentTextReplay: TextProviderReplay = undefined;
  private mode: InlineReasoningMode = "pending";
  private stashedTextStart: TextStartEvent | undefined;
  private reasoningStarted = false;
  private readonly hasProviderReasoning: () => boolean;

  constructor(options: InlineReasoningFilterOptions) {
    this.hasProviderReasoning = options.hasProviderReasoning;
  }

  handleTextEvent(event: TextStreamEvent): ModelStreamEvent[] | undefined {
    switch (event.type) {
      case "text_start":
        return this.handleTextStart(event);
      case "text_delta":
        return this.handleTextDelta(event);
      case "text_end":
        return this.handleTextEnd(event);
      default:
        return undefined;
    }
  }

  /** 流结尾/attempt 结束：把还在缓冲的内容按已判定状态收口。幂等。 */
  finish(): ModelStreamEvent[] {
    if (this.mode === "done") return [];
    const events: ModelStreamEvent[] = [];
    if (this.mode === "reasoning") {
      if (!this.reasoningStarted) {
        this.reasoningStarted = true;
        events.push({ type: "reasoning_start", id: REASONING_BLOCK_ID });
      }
      if (this.buffer.length > 0) {
        events.push({ type: "reasoning_delta", id: REASONING_BLOCK_ID, text: this.buffer });
      }
      events.push(this.reasoningEndEvent());
    } else if (this.mode === "pending") {
      events.push(...this.flushBufferedText());
    }
    this.buffer = "";
    this.stashedTextStart = undefined;
    this.reasoningStarted = false;
    this.mode = "done";
    return events;
  }

  private handleTextStart(event: TextStartEvent): ModelStreamEvent[] {
    this.currentTextId = event.id ?? this.currentTextId;
    this.currentTextReplay = event.providerReplay;
    if (this.mode === "text" || this.mode === "done") return [event];
    // 判定完成前先扣住 start，避免为纯思考块创建空的正文块。
    this.stashedTextStart = event;
    return [];
  }

  private handleTextDelta(
    event: Extract<ModelStreamEvent, { type: "text_delta" }>,
  ): ModelStreamEvent[] {
    if (this.mode === "text" || this.mode === "done") return [event];

    this.currentTextId = event.id ?? this.currentTextId;
    this.currentTextReplay = event.providerReplay;
    this.buffer += event.text;
    if (this.mode === "pending") {
      const events = this.resolvePending();
      // 正文已经判定为普通文本时，后续 delta 走快路径，不再缓冲。
      return events;
    }
    return this.mode === "reasoning" || this.mode === "dropping" ? this.consumeReasoning() : [];
  }

  private handleTextEnd(
    event: Extract<ModelStreamEvent, { type: "text_end" }>,
  ): ModelStreamEvent[] {
    if (this.mode === "text" || this.mode === "done") return [event];
    if (this.mode === "reasoning" || this.mode === "dropping") {
      const events: ModelStreamEvent[] = [];
      if (this.mode === "reasoning") {
        if (!this.reasoningStarted) {
          this.reasoningStarted = true;
          events.push({ type: "reasoning_start", id: REASONING_BLOCK_ID });
        }
        if (this.buffer.length > 0) {
          events.push({ type: "reasoning_delta", id: REASONING_BLOCK_ID, text: this.buffer });
        }
        events.push(this.reasoningEndEvent());
      }
      this.buffer = "";
      this.reasoningStarted = false;
      // 正文块结束时仍没看到闭标签：回到开头状态，允许下一个正文块继续判定。
      this.mode = "pending";
      this.stashedTextStart = undefined;
      return events;
    }
    if (this.mode === "pending") {
      // 空正文块（或只有空白）结束：仍回到开头状态，不把标签判定永久关掉。
      const events = this.flushBufferedText();
      this.stashedTextStart = undefined;
      return events.length > 0 ? [...events, event] : [];
    }
    return [];
  }

  private resolvePending(): ModelStreamEvent[] {
    const open = OPEN_TAG_PATTERN.exec(this.buffer);
    if (open) {
      const rest = this.buffer.slice(open[0].length);
      this.buffer = "";
      this.beginReasoning();
      this.buffer = rest;
      return this.consumeReasoning();
    }

    const stripped = this.buffer.replace(/^\s*/, "");
    const couldStillOpen =
      `<${OPEN_TAG_NAME}`.startsWith(stripped) ||
      new RegExp(`^<${OPEN_TAG_NAME}\\s*$`).test(stripped);
    if (couldStillOpen) return [];
    if (stripped.length === 0 && this.buffer.length < MAX_LEADING_WHITESPACE) return [];

    // 确认不是 think 标签：按普通正文一次性发出。
    this.mode = "text";
    return this.flushBufferedText();
  }

  private beginReasoning(): void {
    if (this.hasProviderReasoning()) {
      // provider 已有 reasoning 通道，正文里的 think 块是重复内容，丢弃但不重复上报。
      this.mode = "dropping";
      return;
    }
    this.mode = "reasoning";
  }

  private consumeReasoning(): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [];
    if (this.mode === "reasoning" && !this.reasoningStarted) {
      this.reasoningStarted = true;
      events.push({ type: "reasoning_start", id: REASONING_BLOCK_ID });
    }

    const closeIndex = this.buffer.indexOf(CLOSE_TAG);
    if (closeIndex >= 0) {
      const reasoningText = this.buffer.slice(0, closeIndex);
      const rest = this.buffer.slice(closeIndex + CLOSE_TAG.length);
      this.buffer = "";
      if (this.mode === "reasoning") {
        if (reasoningText.length > 0) {
          events.push({ type: "reasoning_delta", id: REASONING_BLOCK_ID, text: reasoningText });
        }
        events.push(this.reasoningEndEvent());
        this.reasoningStarted = false;
      }
      this.mode = "text";
      if (rest.length > 0) events.push(...this.emitText(rest));
      return events;
    }

    // 闭标签可能被 chunk 切开：只保留尾部半个标签。
    const safeLength = this.buffer.length - CLOSE_TAG_TAIL_LENGTH;
    if (safeLength <= 0) return events;
    const chunk = this.buffer.slice(0, safeLength);
    this.buffer = this.buffer.slice(safeLength);
    if (this.mode === "reasoning") {
      events.push({ type: "reasoning_delta", id: REASONING_BLOCK_ID, text: chunk });
    }
    return events;
  }

  private flushBufferedText(): ModelStreamEvent[] {
    const text = this.buffer;
    this.buffer = "";
    return text.length > 0 ? this.emitText(text) : [];
  }

  private emitText(text: string): ModelStreamEvent[] {
    const start = this.stashedTextStart;
    this.stashedTextStart = undefined;
    return [
      ...(start ? [start] : []),
      {
        type: "text_delta",
        id: start?.id ?? this.currentTextId,
        text,
        ...(this.currentTextReplay ? { providerReplay: this.currentTextReplay } : {}),
      },
    ];
  }

  private reasoningEndEvent(): ModelStreamEvent {
    return { type: "reasoning_end", id: REASONING_BLOCK_ID };
  }
}
