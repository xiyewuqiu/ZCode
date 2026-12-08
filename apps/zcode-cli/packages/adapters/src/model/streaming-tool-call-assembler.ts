import type { Logger, ModelStreamEvent, ModelToolCall } from "@zcode/contracts";
import { InlineReasoningStreamFilter } from "./inline-reasoning.js";
import { normalizeModelToolInput } from "./tool-input-normalization.js";
import { normalizeModelToolName } from "./tool-call-validation.js";

interface StreamingToolCallAssemblerOptions {
  logger?: Logger;
}

/**
 * 流式事件状态机：负责 tool_calls 的提交顺序、去重，以及正文里内联 think 块的拆分。
 *
 * 修复原因：
 * 1. 旧实现遇到“final tool_call 先到、tool_input_end 后到”的乱序网关时直接丢弃 final call，
 *    整个工具调用凭空消失。现在先暂存到对应 id，等 end（或流结束）再提交。
 * 2. 并行调用的提交顺序依赖 AI SDK 的到达顺序；这里按首次出现顺序记录，快照与 UI 都稳定。
 * 3. 正文开头的内联 think 块转成 reasoning 事件，避免思考泄漏到用户可见正文。
 */
export class StreamingToolCallAssembler {
  private readonly completedStreamingInputIds = new Set<string>();
  /** final call 已到但 tool_input_end 未到的调用：先暂存，流结束前必须提交。 */
  private readonly deferredToolCalls = new Map<string, ModelToolCall>();
  private hasReasoningChannel = false;
  private readonly inlineReasoning = new InlineReasoningStreamFilter({
    hasProviderReasoning: () => this.hasReasoningChannel,
  });
  private readonly logger?: Logger;
  private readonly normalizedToolCalls = new Map<string, ModelToolCall>();
  private readonly providerExecutedById = new Map<string, boolean>();
  private readonly streamingInputIds = new Set<string>();
  /** 首次出现顺序（start 或 final call），用于让并行调用输出稳定排序。 */
  private readonly toolCallOrder: string[] = [];

  constructor(options: StreamingToolCallAssemblerOptions = {}) {
    this.logger = options.logger;
  }

  snapshotNormalizedToolCalls(): ModelToolCall[] {
    const ordered: ModelToolCall[] = [];
    for (const id of this.toolCallOrder) {
      const toolCall = this.normalizedToolCalls.get(id);
      if (toolCall) ordered.push({ ...toolCall });
    }
    // 防御：极端顺序下如有未登记进 order 的调用，追加在末尾而不是丢掉。
    for (const [id, toolCall] of Array.from(this.normalizedToolCalls)) {
      if (!this.toolCallOrder.includes(id)) ordered.push({ ...toolCall });
    }
    return ordered;
  }

  handle(event: ModelStreamEvent): ModelStreamEvent[] {
    switch (event.type) {
      case "text_start":
      case "text_delta":
      case "text_end":
        return this.inlineReasoning.handleTextEvent(event) ?? [event];

      case "reasoning_start":
      case "reasoning_delta":
      case "reasoning_end":
        // provider 已经提供 reasoning 通道：正文里的内联 think 块视为重复内容。
        this.hasReasoningChannel = true;
        return [event];

      case "tool_input_start":
        return this.handleToolInputStart(event);

      case "tool_input_delta":
        return this.normalizedToolCalls.has(event.id) ? [] : [event];

      case "tool_input_end":
        return this.handleToolInputEnd(event);

      case "tool_call":
        return this.handleToolCall(event.toolCall);

      case "finish":
        return [...this.flush(), event];

      default:
        return [event];
    }
  }

  flush(): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [...this.inlineReasoning.finish()];
    // 乱序/缺 tool_input_end 的 final call 在这里兜底提交，不能静默丢弃。
    for (const toolCall of Array.from(this.deferredToolCalls.values())) {
      events.push(...this.commitToolCall(toolCall));
    }
    this.deferredToolCalls.clear();
    this.completedStreamingInputIds.clear();
    this.providerExecutedById.clear();
    this.streamingInputIds.clear();
    return events;
  }

  private handleToolInputStart(
    event: Extract<ModelStreamEvent, { type: "tool_input_start" }>,
  ): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(event.id)) {
      return [];
    }

    const toolName = normalizeModelToolName(event.toolName, {
      providerExecuted: event.providerExecuted,
      source: "streamText",
      streamEventType: event.type,
      toolCallId: event.id,
    });
    if (event.providerExecuted !== undefined) {
      this.providerExecutedById.set(event.id, event.providerExecuted);
    }
    this.streamingInputIds.add(event.id);
    this.recordOrder(event.id);
    return [{ ...event, toolName }];
  }

  private handleToolInputEnd(
    event: Extract<ModelStreamEvent, { type: "tool_input_end" }>,
  ): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(event.id)) {
      return [];
    }
    this.completedStreamingInputIds.add(event.id);
    const deferred = this.deferredToolCalls.get(event.id);
    if (!deferred) {
      return [event];
    }
    // end 之前的暂存调用与 end 一起按“流式输入结束 -> final call”的既有顺序提交。
    this.deferredToolCalls.delete(event.id);
    return [event, ...this.commitToolCall(deferred)];
  }

  private handleToolCall(toolCall: ModelToolCall): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(toolCall.id)) {
      return [];
    }
    this.recordOrder(toolCall.id);
    if (
      this.streamingInputIds.has(toolCall.id) &&
      !this.completedStreamingInputIds.has(toolCall.id)
    ) {
      // 已进入流式 input 生命周期但还没收到 tool_input_end：final call 更完整，
      // 不能替代缺失的 end，也不能丢弃；暂存到 end 或 flush 时按原顺序提交。
      if (!this.deferredToolCalls.has(toolCall.id)) {
        this.deferredToolCalls.set(toolCall.id, toolCall);
      }
      return [];
    }
    return this.commitToolCall(toolCall);
  }

  private commitToolCall(toolCall: ModelToolCall): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(toolCall.id)) {
      return [];
    }

    const providerExecuted =
      toolCall.providerExecuted ?? this.providerExecutedById.get(toolCall.id);
    const toolName = normalizeModelToolName(toolCall.name, {
      providerExecuted,
      source: "streamText",
      streamEventType: "tool_call",
      toolCallId: toolCall.id,
    });
    const normalizedToolCall = {
      ...toolCall,
      input: normalizeModelToolInput(toolCall.input, {
        logger: this.logger,
        source: "streamText",
        toolName,
      }),
      name: toolName,
      // 流式 start 可能携带 final call 省略的 provider 执行标记。
      // 这里只补回原有元数据，不改变工具提交、重试或执行语义。
      providerExecuted,
    };
    this.completedStreamingInputIds.delete(toolCall.id);
    this.providerExecutedById.delete(toolCall.id);
    this.streamingInputIds.delete(toolCall.id);
    this.normalizedToolCalls.set(normalizedToolCall.id, normalizedToolCall);
    return [{ type: "tool_call", toolCall: normalizedToolCall }];
  }

  private recordOrder(id: string): void {
    if (!this.toolCallOrder.includes(id)) this.toolCallOrder.push(id);
  }
}
