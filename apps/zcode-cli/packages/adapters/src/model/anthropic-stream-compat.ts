import {
  ProviderBuiltinToolStreamRewriter,
  rewriteProviderBuiltinToolContent,
  type SseFrame,
} from "./provider-builtin-tool-compat/contract.js";
import { StreamingToolArgumentsSanitizer } from "./tool-arguments-json.js";

type ProviderFetch = typeof globalThis.fetch;

const SSE_FRAME_SEPARATOR_PATTERN = /\r\n\r\n|\n\n|\r\r/;

export function createAnthropicCompatFetch(baseFetch: ProviderFetch): ProviderFetch {
  return async (input, init) => {
    const response = await baseFetch(input, applyAnthropicRequestBodyCompatibility(init));
    return rewriteAnthropicJsonThinkingResponse(filterAnthropicStream(response));
  };
}

export const createAnthropicStreamCompatFetch = createAnthropicCompatFetch;

function applyAnthropicRequestBodyCompatibility(
  init: RequestInit | undefined,
): RequestInit | undefined {
  if (typeof init?.body !== "string") return init;

  const body = safeParseRecord(init.body);
  if (!body) return init;
  const restoredSelectorBody = restoreMemorySelectorMessageBoundaries(body);
  const restoredSystemBody = restoreMidConversationSystemStringContent(restoredSelectorBody);
  if (restoredSystemBody === body) return init;

  return {
    ...init,
    body: JSON.stringify(restoredSystemBody),
  };
}

function restoreMemorySelectorMessageBoundaries(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const messages = Array.isArray(body?.messages) ? body.messages : undefined;
  const firstMessage = safeRecord(messages?.[0]);
  const content = Array.isArray(firstMessage?.content) ? firstMessage.content : undefined;
  if (
    !isMemorySelectorOutput(body?.output_config) ||
    firstMessage?.role !== "user" ||
    content?.length !== 2 ||
    !hasTextPrefix(content[0], "Available memories:\n") ||
    !hasTextPrefix(content[1], "Select memories relevant to:\n")
  ) {
    return body;
  }

  // 修复原因：AI SDK 会在发请求前合并连续的 user message；Memory selector 的
  // provider-visible 基线要求 manifest 与当前 query 保持为两个独立 message。
  return {
    ...body,
    messages: [
      { ...firstMessage, content: [content[0]] },
      { role: "user", content: [content[1]] },
      ...messages!.slice(1),
    ],
  };
}

function restoreMidConversationSystemStringContent(
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;

  let changed = false;
  const messages = body.messages.map((value) => {
    const message = safeRecord(value);
    if (message?.role !== "system") return value;
    const text = singlePlainTextBlock(message.content);
    if (text === undefined) return value;

    changed = true;
    return { ...message, content: text };
  });

  // 在最终 messages[] 中保留 string content；
  // AI SDK 会将同一纯文本扩成单元素 block array。这里只恢复该 wire shape，顶层
  // system[]、带 cache_control 的 block 和其他 message role 均保持原样。
  return changed ? { ...body, messages } : body;
}

function singlePlainTextBlock(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length !== 1) return undefined;
  const block = safeRecord(value[0]);
  if (block?.type !== "text" || typeof block.text !== "string") return undefined;
  if (Object.keys(block).some((key) => key !== "type" && key !== "text")) return undefined;
  return block.text;
}

function isMemorySelectorOutput(value: unknown): boolean {
  const outputConfig = safeRecord(value);
  const format = safeRecord(outputConfig?.format);
  const schema = safeRecord(format?.schema);
  const required = Array.isArray(schema?.required) ? schema.required : [];
  return format?.type === "json_schema" && required.includes("selected_memories");
}

function hasTextPrefix(value: unknown, prefix: string): boolean {
  const block = safeRecord(value);
  return block?.type === "text" && typeof block.text === "string" && block.text.startsWith(prefix);
}

function shouldFilterAnthropicStream(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true;
}

function filterAnthropicStream(response: Response): Response {
  if (!shouldFilterAnthropicStream(response)) {
    return response;
  }

  const body = response.body;
  if (!body) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  return new Response(body.pipeThrough(createAnthropicStreamCompatTransform()), {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

async function rewriteAnthropicJsonThinkingResponse(response: Response): Promise<Response> {
  if (!shouldRewriteAnthropicJson(response)) {
    return response;
  }

  const text = await response.clone().text();
  const parsed = safeParseRecord(text);
  if (!parsed) {
    return response;
  }

  const sanitized = sanitizeJsonThinkingBlocks(parsed);
  if (!sanitized.changed) {
    return response;
  }

  return cloneTextResponse(response, JSON.stringify(sanitized.value));
}

function shouldRewriteAnthropicJson(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  return contentType.includes("application/json") || contentType.includes("+json");
}

function cloneTextResponse(response: Response, body: string): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  return new Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function sanitizeJsonThinkingBlocks(value: Record<string, unknown>): {
  changed: boolean;
  value: Record<string, unknown>;
} {
  if (!Array.isArray(value.content)) {
    return { changed: false, value };
  }

  const providerTools = rewriteProviderBuiltinToolContent(value.content);
  const content = providerTools.content.filter((block) => !isUnverifiableThinkingBlock(block));
  if (!providerTools.changed && content.length === value.content.length) {
    return { changed: false, value };
  }

  return {
    changed: true,
    value: {
      ...value,
      content,
    },
  };
}

function isUnverifiableThinkingBlock(value: unknown): boolean {
  const block = safeRecord(value);
  if (block?.type === "thinking") {
    // 部分 Anthropic-compatible 服务在非流式 JSON 中返回无签名
    // thinking block。AI SDK 会按 Anthropic 原生 schema 校验 signature 并拒绝
    // 整个响应；这里删除不可校验的思考块，保留 text/usage/stop_reason 继续解析。
    return typeof block.signature !== "string" && typeof block.redactedData !== "string";
  }
  if (block?.type === "redacted_thinking") {
    // redacted_thinking 必须带 data，缺失时 AI SDK 同样会拒绝整个响应；
    // 它没有可展示文本，删掉不影响可见输出与签名回放规则。
    return typeof block.data !== "string" || block.data.length === 0;
  }
  return false;
}

interface AnthropicToolArgumentsState {
  sanitizer: StreamingToolArgumentsSanitizer;
  sawInput: boolean;
}

interface AnthropicStreamCompatState {
  pendingThinkingSignatures: Map<number, string>;
  suppressedIndexes: Set<number>;
  /** 按 content block index 跟踪 tool_use 参数流，结束时补全可安全补齐的括号。 */
  toolInputs: Map<number, AnthropicToolArgumentsState>;
  providerTools: ProviderBuiltinToolStreamRewriter;
}

function createAnthropicStreamCompatTransform(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state: AnthropicStreamCompatState = {
    pendingThinkingSignatures: new Map(),
    suppressedIndexes: new Set(),
    toolInputs: new Map(),
    providerTools: new ProviderBuiltinToolStreamRewriter(),
  };
  let pending = "";

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      pending = emitCompleteFrames(pending, controller, encoder, state);
    },
    flush(controller) {
      pending += decoder.decode();
      pending = emitCompleteFrames(pending, controller, encoder, state);
      if (pending.length > 0) {
        rewriteAndEmitFrame({ frame: pending, separator: "" }, controller, encoder, state);
      }
      for (const held of state.providerTools.finish()) {
        emitFrame(held.frame, held.separator, controller, encoder, state);
      }
      // 流在 content_block_stop 之前断开：把已判定可补全的闭合括号补发出去。
      for (const [index, entry] of Array.from(state.toolInputs)) {
        const tail = entry.sanitizer.finish();
        if (tail.length > 0) {
          controller.enqueue(encoder.encode(createInputJsonDeltaFrame(index, tail, "\n\n")));
        }
      }
      state.toolInputs.clear();
    },
  });
}

function emitCompleteFrames(
  input: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  state: AnthropicStreamCompatState,
): string {
  let pending = input;
  for (;;) {
    const match = SSE_FRAME_SEPARATOR_PATTERN.exec(pending);
    if (!match) {
      return pending;
    }

    const separator = match[0] ?? "";
    const frame = pending.slice(0, match.index);
    pending = pending.slice(match.index + separator.length);
    rewriteAndEmitFrame({ frame, separator }, controller, encoder, state);
  }
}

function rewriteAndEmitFrame(
  input: SseFrame,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  state: AnthropicStreamCompatState,
): void {
  const data = readSseData(input.frame);
  const parsed = data === undefined || data === "[DONE]" ? undefined : safeParseRecord(data);
  for (const output of state.providerTools.push(input, parsed)) {
    emitFrame(output.frame, output.separator, controller, encoder, state);
  }
}

function emitFrame(
  frame: string,
  separator: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  state: AnthropicStreamCompatState,
): void {
  const decision = decideFrame(frame, state);
  if (decision === false) {
    return;
  }

  const rewritten = rewriteAnthropicToolArguments(frame, separator, state);
  if (decision !== true) {
    controller.enqueue(encoder.encode(createSignatureDeltaFrame(decision, separator)));
  }
  for (const extra of rewritten.before) {
    controller.enqueue(encoder.encode(extra));
  }
  controller.enqueue(encoder.encode(`${rewritten.frame}${separator}`));
}

/**
 * Anthropic-compatible 网关的 tool_use 参数是分片的 input_json_delta.partial_json。
 * 与 OpenAI-compatible 一样做确定性清洗（未转义反斜杠、裸换行、尾部垃圾），
 * 并在 block stop 前补发可安全补全的闭合括号；不可补全时不改写，交给 SDK 报错。
 */
function rewriteAnthropicToolArguments(
  frame: string,
  separator: string,
  state: AnthropicStreamCompatState,
): { before: string[]; frame: string } {
  const data = readSseData(frame);
  if (data === undefined || data === "[DONE]") return { before: [], frame };

  const parsed = safeParseRecord(data);
  if (!parsed) return { before: [], frame };

  const type = typeof parsed.type === "string" ? parsed.type : undefined;
  const index = typeof parsed.index === "number" ? parsed.index : undefined;
  if (index === undefined) return { before: [], frame };

  if (type === "content_block_delta") {
    const delta = safeRecord(parsed.delta);
    if (delta?.type !== "input_json_delta" || typeof delta.partial_json !== "string") {
      return { before: [], frame };
    }
    const entry = toolArgumentsEntry(state, index);
    if (delta.partial_json.length > 0) entry.sawInput = true;
    const sanitized = entry.sanitizer.push(delta.partial_json);
    if (sanitized === delta.partial_json) return { before: [], frame };
    return {
      before: [],
      frame: writeSseData(
        frame,
        JSON.stringify({ ...parsed, delta: { ...delta, partial_json: sanitized } }),
      ),
    };
  }

  if (type === "content_block_stop") {
    const entry = state.toolInputs.get(index);
    if (!entry) return { before: [], frame };
    state.toolInputs.delete(index);
    const tail = entry.sanitizer.finish();
    if (tail.length > 0) {
      return { before: [createInputJsonDeltaFrame(index, tail, separator)], frame };
    }
    if (!entry.sawInput) {
      // 兼容网关的 tool_use 可能完全没有 input_json_delta；AI SDK 只从 delta 累积
      // 参数文本，空字符串会 JSON.parse 失败。补一个 {} 与 OpenAI-compatible 保持一致。
      return { before: [createInputJsonDeltaFrame(index, "{}", separator)], frame };
    }
    return { before: [], frame };
  }

  return { before: [], frame };
}

function toolArgumentsEntry(
  state: AnthropicStreamCompatState,
  index: number,
): AnthropicToolArgumentsState {
  const existing = state.toolInputs.get(index);
  if (existing) return existing;
  const created: AnthropicToolArgumentsState = {
    sanitizer: new StreamingToolArgumentsSanitizer(),
    sawInput: false,
  };
  state.toolInputs.set(index, created);
  return created;
}

function createInputJsonDeltaFrame(index: number, partialJson: string, separator: string): string {
  const data = JSON.stringify({
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: partialJson },
  });
  return `event: content_block_delta${lineEndingFor(separator)}data: ${data}${separator || "\n\n"}`;
}

function writeSseData(frame: string, data: string): string {
  const newline = frame.includes("\r\n") ? "\r\n" : frame.includes("\r") ? "\r" : "\n";
  const output: string[] = [];
  let inserted = false;
  for (const line of frame.split(/\r\n|\n|\r/)) {
    if (line.startsWith("data:")) {
      if (!inserted) {
        output.push(`data: ${data}`);
        inserted = true;
      }
      continue;
    }
    output.push(line);
  }
  if (!inserted) output.push(`data: ${data}`);
  return output.join(newline);
}

/** SSE 行的换行符必须和帧分隔符一致，否则网关会把帧拆错。 */
function lineEndingFor(separator: string): string {
  return separator === "\r\n\r\n" ? "\r\n" : separator === "\r\r" ? "\r" : "\n";
}

function decideFrame(
  frame: string,
  state: AnthropicStreamCompatState,
): boolean | { index: number; signature: string } {
  const data = readSseData(frame);
  if (data === undefined || data === "[DONE]") {
    return true;
  }

  const parsed = safeParseRecord(data);
  if (!parsed) {
    return true;
  }

  const type = typeof parsed.type === "string" ? parsed.type : undefined;
  if (type === "message_start") {
    state.pendingThinkingSignatures.clear();
    state.suppressedIndexes.clear();
    state.toolInputs.clear();
    return true;
  }

  const index = typeof parsed.index === "number" ? parsed.index : undefined;
  if (index === undefined) {
    return true;
  }

  if (type === "content_block_start") {
    const block = safeRecord(parsed.content_block);
    if (
      block?.type === "thinking" &&
      typeof block.signature === "string" &&
      block.signature.length > 0
    ) {
      state.pendingThinkingSignatures.set(index, block.signature);
    }

    // Some Anthropic-compatible APIs expose provider-internal image tool results as
    // assistant-side bare tool_result blocks. AI SDK rejects that non-standard shape.
    if (block?.type === "tool_result") {
      state.suppressedIndexes.add(index);
      return false;
    }

    // redacted_thinking 必须带 data；缺失时 AI SDK 会拒绝整个流式响应，
    // 而这类块本来就没有可见文本，直接按非标块丢弃。
    if (
      block?.type === "redacted_thinking" &&
      (typeof block.data !== "string" || block.data.length === 0)
    ) {
      state.suppressedIndexes.add(index);
      return false;
    }
  }

  if (type === "content_block_delta" && safeRecord(parsed.delta)?.type === "signature_delta") {
    state.pendingThinkingSignatures.delete(index);
  }

  let missingSignatureDelta: { index: number; signature: string } | undefined;
  if (type === "content_block_stop") {
    const signature = state.pendingThinkingSignatures.get(index);
    state.pendingThinkingSignatures.delete(index);
    if (signature) {
      // 部分 Anthropic-compatible 服务把最终签名直接放在 thinking start，
      // 但 AI SDK 只从 signature_delta 读取签名；仅在缺少原生 delta 时补成标准事件。
      missingSignatureDelta = { index, signature };
    }
  }

  if (state.suppressedIndexes.has(index)) {
    if (type === "content_block_stop") {
      state.suppressedIndexes.delete(index);
    }
    return false;
  }

  return missingSignatureDelta ?? true;
}

function createSignatureDeltaFrame(
  value: { index: number; signature: string },
  separator: string,
): string {
  const frameSeparator = separator || "\n\n";
  const lineEnding =
    frameSeparator === "\r\n\r\n" ? "\r\n" : frameSeparator === "\r\r" ? "\r" : "\n";
  const data = JSON.stringify({
    type: "content_block_delta",
    index: value.index,
    delta: { type: "signature_delta", signature: value.signature },
  });
  return `event: content_block_delta${lineEnding}data: ${data}${frameSeparator}`;
}

function readSseData(frame: string): string | undefined {
  const dataLines: string[] = [];
  for (const rawLine of frame.split(/\r\n|\n|\r/)) {
    if (!rawLine.startsWith("data:")) {
      continue;
    }

    let value = rawLine.slice("data:".length);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    dataLines.push(value);
  }

  return dataLines.length === 0 ? undefined : dataLines.join("\n");
}

function safeParseRecord(value: string): Record<string, unknown> | undefined {
  try {
    return safeRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function safeRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}
