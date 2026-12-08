import { StreamingToolArgumentsSanitizer } from "./tool-arguments-json.js";

// ============================================================
// OpenAI-compatible 网关的 wire 归一化
// ============================================================
// 目标：任意第三方 OpenAI Chat Completions 兼容网关（DeepSeek/Qwen/自建代理）都能稳定产出
// tool_calls 与 reasoning。这里只修正线协议形状，不解析业务字段，也不按供应商/模型名分支。
//
// 修复原因（流式 tool_calls）：
// 1. 部分网关每块都带 index，但并行调用都写 index: 0；另一些只给 id 不给 index；
//    还有的只在首块给 id/name。AI SDK 只按 index 累积参数，index 缺失/重复时会抛错或把
//    不同调用的 arguments 拼到一起。这里按 id 优先、index 次之、最后回退到唯一未完成槽位
//    的规则归属到稳定槽位，并给每个槽位分配规范 index。
// 2. 部分网关把首块拆成“先 arguments、后 id/name”，AI SDK 要求首块同时有 id 和 name。
//    在元数据到齐前暂存参数，到齐后一次性发出，不丢调用。
// 3. function.arguments 既可能被切成多块，也可能被下发成已解析对象，还可能包含未转义的
//    反斜杠/裸换行。这里对参数文本做与 tool-input-normalization 相同的确定性清洗。
//
// 修复原因（reasoning）：
// 部分网关同时在 delta 里给 reasoning_content 和 reasoning（内容相同或其中一个为空），
// AI SDK 会据此生成两份 reasoning 文本。这里只删除完全重复或空的那一份。

type ProviderFetch = typeof globalThis.fetch;

const SSE_FRAME_SEPARATOR_PATTERN = /\r\n\r\n|\n\n|\r\r/;
const DEFAULT_FRAME_SEPARATOR = "\n\n";

export function createOpenAICompatibleCompatFetch(baseFetch: ProviderFetch): ProviderFetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true) {
      return rewriteOpenAiCompatibleStream(response);
    }
    if (isJsonResponse(response)) {
      return rewriteOpenAiCompatibleJsonResponse(response);
    }
    return response;
  };
}

interface SseFrame {
  frame: string;
  separator: string;
}

interface ToolCallSlot {
  /** 发给 AI SDK 的规范 index，全程稳定。 */
  index: number;
  id?: string;
  name?: string;
  started: boolean;
  /** 元数据未到齐前暂存的参数文本（已清洗）。 */
  heldArguments: string;
  sanitizer: StreamingToolArgumentsSanitizer;
  sawArguments: boolean;
  tailFlushed: boolean;
}

interface ChoiceToolState {
  nextIndex: number;
  rawIndexToSlot: Map<number, ToolCallSlot>;
  slots: ToolCallSlot[];
  idToSlot: Map<string, ToolCallSlot>;
}

interface StreamState {
  baseChunk: Record<string, unknown>;
  choices: Map<number, ChoiceToolState>;
}

function createStreamState(): StreamState {
  return { baseChunk: {}, choices: new Map() };
}

function choiceState(state: StreamState, choiceIndex: number): ChoiceToolState {
  const existing = state.choices.get(choiceIndex);
  if (existing) return existing;
  const created: ChoiceToolState = {
    idToSlot: new Map(),
    nextIndex: 0,
    rawIndexToSlot: new Map(),
    slots: [],
  };
  state.choices.set(choiceIndex, created);
  return created;
}

function createSlot(choice: ChoiceToolState, rawIndex: number | undefined): ToolCallSlot {
  const slot: ToolCallSlot = {
    heldArguments: "",
    index: choice.nextIndex,
    sanitizer: new StreamingToolArgumentsSanitizer(),
    sawArguments: false,
    started: false,
    tailFlushed: false,
  };
  choice.nextIndex += 1;
  choice.slots.push(slot);
  if (rawIndex !== undefined) choice.rawIndexToSlot.set(rawIndex, slot);
  return slot;
}

/** 把一个 delta 里的 tool_calls 条目归属到稳定槽位并重写成 AI SDK 可累积的形状。 */
function normalizeToolCallDelta(
  choice: ChoiceToolState,
  rawCall: unknown,
): Record<string, unknown> | undefined {
  const call = asRecord(rawCall);
  if (!call) return undefined;

  const rawIndex = readIndex(call.index);
  const id = nonEmptyString(call.id);
  const fn = asRecord(call.function);
  const name = nonEmptyString(fn?.name);
  const argumentsValue = fn?.arguments;
  const argumentText =
    typeof argumentsValue === "string"
      ? argumentsValue
      : argumentsValue === undefined || argumentsValue === null
        ? undefined
        : JSON.stringify(argumentsValue);

  const slot = resolveSlot(choice, rawIndex, id, name, argumentText);
  if (!slot) {
    // 无法安全归属（并行调用中缺 index 也缺 id）：原样透传，让上游自己报错，
    // 绝不把参数拼到另一个调用上。
    return call;
  }

  if (id && !slot.id) {
    slot.id = id;
    choice.idToSlot.set(id, slot);
  }
  if (name && !slot.name) {
    slot.name = name;
  }

  let piece: string | undefined;
  if (argumentText !== undefined) {
    // 空参数块不产生 delta；对象参数在这里序列化一次，避免 AI SDK 收到非字符串。
    piece = argumentText.length > 0 ? slot.sanitizer.push(argumentText) : undefined;
    if (argumentText.length > 0) slot.sawArguments = true;
  }

  if (!slot.started) {
    if (piece) slot.heldArguments += piece;
    if (!slot.id || !slot.name) {
      // 首块必须是 id + name 齐全的 function；缺一个就暂存，等下一块补齐。
      return undefined;
    }
    slot.started = true;
    const args = slot.heldArguments;
    slot.heldArguments = "";
    return {
      index: slot.index,
      id: slot.id,
      type: "function",
      function: { arguments: args, name: slot.name },
    };
  }

  if (!piece) return undefined;
  return { index: slot.index, function: { arguments: piece } };
}

function resolveSlot(
  choice: ChoiceToolState,
  rawIndex: number | undefined,
  id: string | undefined,
  name: string | undefined,
  argumentText: string | undefined,
): ToolCallSlot | undefined {
  // 1. id 是跨块最稳定的身份：重复 id、乱序 index 都先按 id 归位。
  if (id) {
    const byId = choice.idToSlot.get(id);
    if (byId) {
      if (rawIndex !== undefined && byId.index !== rawIndex) {
        choice.rawIndexToSlot.set(rawIndex, byId);
      }
      return byId;
    }
  }

  // 2. 有 index：沿用已有槽位；同 index 新 id 视为被压平的并行调用，拆新槽位。
  if (rawIndex !== undefined) {
    const byIndex = choice.rawIndexToSlot.get(rawIndex);
    if (byIndex) {
      if (!id || !byIndex.id || byIndex.id === id) return byIndex;
      // 网关把并行调用全部写成同一个 index（常见是 0）：拆出独立槽位，避免参数串台。
      return createSlot(choice, undefined);
    }
    return createSlot(choice, rawIndex);
  }

  // 3. 只有 id：新调用。
  if (id) return createSlot(choice, undefined);

  // 4. 既无 index 也无 id：只在唯一未完成槽位时才可安全视为续写。
  if (argumentText !== undefined || name !== undefined) {
    const unfinished = choice.slots.filter((slot) => slot.started);
    if (unfinished.length === 1) return unfinished[0];
    if (choice.slots.length === 1) return choice.slots[0];
  }
  return undefined;
}

/** 归一化一条 SSE 帧：返回 0..n 条可投递帧（尾部补全参数时可能额外插入一帧）。 */
function normalizeStreamFrame(state: StreamState, parsed: Record<string, unknown>): string[] {
  const choices = Array.isArray(parsed.choices) ? parsed.choices : undefined;
  if (!choices) return [];

  const baseChunk = buildBaseChunk(parsed);
  state.baseChunk = baseChunk;

  const frames: string[] = [];
  const nextChoices = choices.map((rawChoice, position) => {
    const choice = asRecord(rawChoice);
    if (!choice) return rawChoice;

    const choiceIndex = readIndex(choice.index) ?? position;
    const delta = asRecord(choice.delta);
    const nextDelta = delta ? normalizeDelta(state, choiceIndex, delta) : delta;

    const finishReason = choice.finish_reason;
    if (finishReason !== null && finishReason !== undefined) {
      // 截断补全必须发生在 finish 帧之前，AI SDK 才会把补齐的括号算进参数。
      frames.push(...flushChoiceArguments(state, choiceIndex));
    }

    if (!nextDelta) {
      // tool_calls 只剩被丢弃的空块：保留 finish_reason，去掉空 delta 内容。
      return { ...choice, delta: {} };
    }
    if (nextDelta === delta) return choice;
    return { ...choice, delta: nextDelta };
  });

  // 原始帧保留全部顶层字段（usage/error 等）；补充帧才使用收窄后的 baseChunk。
  frames.push(toSseDataFrame({ ...parsed, choices: nextChoices }));
  return frames;
}

/** 补充帧只带必要顶层字段，避免把上一帧的 usage 等一次性字段带到参数尾巴上。 */
function buildBaseChunk(parsed: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  for (const key of ["id", "object", "created", "model", "system_fingerprint"] as const) {
    if (parsed[key] !== undefined) base[key] = parsed[key];
  }
  return base;
}

function normalizeDelta(
  state: StreamState,
  choiceIndex: number,
  delta: Record<string, unknown>,
): Record<string, unknown> | undefined {
  let next: Record<string, unknown> = delta;
  let changed = false;

  const dedupedReasoning = dedupeReasoningFields(delta);
  if (dedupedReasoning !== delta) {
    next = dedupedReasoning;
    changed = true;
  }

  const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : undefined;
  if (toolCalls) {
    const choice = choiceState(state, choiceIndex);
    const normalizedCalls: Record<string, unknown>[] = [];
    for (const rawCall of toolCalls) {
      const normalized = normalizeToolCallDelta(choice, rawCall);
      if (normalized) normalizedCalls.push(normalized);
    }
    next = { ...next, tool_calls: normalizedCalls };
    changed = true;
    if (
      normalizedCalls.length === 0 &&
      Object.keys(next).every((key) => key === "tool_calls" || next[key] === undefined)
    ) {
      return undefined;
    }
  }

  return changed ? next : delta;
}

function dedupeReasoningFields(delta: Record<string, unknown>): Record<string, unknown> {
  const reasoningContent = delta.reasoning_content;
  const reasoning = delta.reasoning;
  let next: Record<string, unknown> | undefined;

  if (typeof reasoningContent === "string" && reasoningContent.length === 0) {
    next = { ...delta };
    delete next.reasoning_content;
  }
  if (typeof reasoning === "string" && reasoning.length === 0) {
    next ??= { ...delta };
    delete next.reasoning;
  }
  if (
    typeof reasoningContent === "string" &&
    reasoningContent.length > 0 &&
    typeof reasoning === "string" &&
    reasoning === reasoningContent
  ) {
    next ??= { ...delta };
    delete next.reasoning;
  }
  return next ?? delta;
}

/** 参数流结束：把可安全补全的闭合括号作为额外 delta 发出；无参数调用补成 {}。 */
function flushChoiceArguments(state: StreamState, choiceIndex: number): string[] {
  const choice = state.choices.get(choiceIndex);
  if (!choice) return [];
  const frames: string[] = [];
  for (const slot of choice.slots) {
    if (slot.tailFlushed) continue;
    slot.tailFlushed = true;
    const tail = slot.sanitizer.finish();

    if (!slot.started) {
      if (!slot.id && !slot.name && !slot.sawArguments) continue;
      // 元数据始终没凑齐：仍然把调用发给 SDK（缺失 name 由 SDK/adapter 报明确错误），
      // 不能静默丢弃。没有 id 时给一个本流稳定的合成 id，便于闭环 tool error。
      const args = slot.heldArguments + tail;
      frames.push(
        toSseDataFrame({
          ...state.baseChunk,
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    function: { arguments: args.length > 0 ? args : "{}", name: slot.name ?? "" },
                    id: slot.id ?? `toolcall_${choiceIndex}_${slot.index}`,
                    index: slot.index,
                    type: "function",
                  },
                ],
              },
              finish_reason: null,
              index: choiceIndex,
            },
          ],
        }),
      );
      continue;
    }

    const payload = tail.length > 0 ? tail : slot.sawArguments ? "" : "{}";
    if (payload.length === 0) continue;
    frames.push(
      toSseDataFrame({
        ...state.baseChunk,
        choices: [
          {
            delta: { tool_calls: [{ index: slot.index, function: { arguments: payload } }] },
            finish_reason: null,
            index: choiceIndex,
          },
        ],
      }),
    );
  }
  return frames;
}

function rewriteOpenAiCompatibleStream(response: Response): Response {
  const body = response.body;
  if (!body) return response;

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  return new Response(body.pipeThrough(createOpenAiCompatibleStreamTransform()), {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function createOpenAiCompatibleStreamTransform(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state = createStreamState();
  let pending = "";

  const emitFrames = (
    controller: TransformStreamDefaultController<Uint8Array>,
    frames: string[],
    separator: string,
  ): void => {
    frames.forEach((frame, index) => {
      const tail = index === frames.length - 1 ? separator : DEFAULT_FRAME_SEPARATOR;
      controller.enqueue(encoder.encode(`${frame}${tail}`));
    });
  };

  const emitOriginal = (
    controller: TransformStreamDefaultController<Uint8Array>,
    input: SseFrame,
  ): void => {
    controller.enqueue(encoder.encode(`${input.frame}${input.separator}`));
  };

  const handleFrame = (
    input: SseFrame,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void => {
    const sse = readSseFrame(input.frame);
    if (sse.data === undefined) {
      emitOriginal(controller, input);
      return;
    }
    if (sse.data.trim() === "[DONE]") {
      const flushed = Array.from(state.choices.keys()).flatMap((choiceIndex) =>
        flushChoiceArguments(state, choiceIndex),
      );
      emitFrames(controller, [...flushed, input.frame], input.separator);
      return;
    }
    const parsed = safeParseRecord(sse.data);
    if (!parsed) {
      emitOriginal(controller, input);
      return;
    }
    const frames = normalizeStreamFrame(state, parsed);
    if (frames.length === 0) {
      emitOriginal(controller, input);
      return;
    }
    // 保留 event:/id: 等非 data 行（网关的 error 事件依赖它），只重写 data 负载。
    const rewritten = frames.map((frame) => `${sse.prefix}${frame}`);
    emitFrames(controller, rewritten, input.separator);
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      for (;;) {
        const match = SSE_FRAME_SEPARATOR_PATTERN.exec(pending);
        if (!match) break;
        const separator = match[0] ?? DEFAULT_FRAME_SEPARATOR;
        const frame = pending.slice(0, match.index);
        pending = pending.slice(match.index + separator.length);
        handleFrame({ frame, separator }, controller);
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.length > 0) {
        handleFrame({ frame: pending, separator: "" }, controller);
        pending = "";
      }
      const flushed = Array.from(state.choices.keys()).flatMap((choiceIndex) =>
        flushChoiceArguments(state, choiceIndex),
      );
      emitFrames(controller, flushed, "");
    },
  });
}

async function rewriteOpenAiCompatibleJsonResponse(response: Response): Promise<Response> {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(await response.clone().text()));
  } catch {
    return response;
  }
  if (!parsed) return response;

  const normalized = normalizeChatCompletionJson(parsed);
  if (!normalized) return response;

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(JSON.stringify(normalized), {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * 非流式 Chat Completions 形状修正：
 * - `function.arguments` 已是对象时序列化（AI SDK 只接受字符串）；
 * - reasoning_content / reasoning 完全重复或为空时只保留一份。
 */
export function normalizeChatCompletionJson(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const choices = Array.isArray(body.choices) ? body.choices : undefined;
  if (!choices) return undefined;

  let changed = false;
  const nextChoices = choices.map((rawChoice) => {
    const choice = asRecord(rawChoice);
    const message = asRecord(choice?.message);
    if (!choice || !message) return rawChoice;

    let nextMessage: Record<string, unknown> = message;
    const reasoningMessage = dedupeReasoningFields(message);
    if (reasoningMessage !== message) {
      nextMessage = reasoningMessage;
      changed = true;
    }

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : undefined;
    if (toolCalls) {
      let toolCallsChanged = false;
      const nextToolCalls = toolCalls.map((rawCall) => {
        const call = asRecord(rawCall);
        const fn = asRecord(call?.function);
        if (!call || !fn) return rawCall;
        const args = fn.arguments;
        if (args === undefined || typeof args === "string") return rawCall;
        toolCallsChanged = true;
        return { ...call, function: { ...fn, arguments: JSON.stringify(args) } };
      });
      if (toolCallsChanged) {
        nextMessage = { ...nextMessage, tool_calls: nextToolCalls };
        changed = true;
      }
    }

    if (nextMessage === message) return choice;
    return { ...choice, message: nextMessage };
  });

  return changed ? { ...body, choices: nextChoices } : undefined;
}

function isJsonResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  return contentType.includes("application/json") || contentType.includes("+json");
}

function readSseFrame(frame: string): { data?: string; prefix: string } {
  const dataLines: string[] = [];
  const otherLines: string[] = [];
  for (const rawLine of frame.split(/\r\n|\n|\r/)) {
    if (rawLine.startsWith("data:")) {
      let value = rawLine.slice("data:".length);
      if (value.startsWith(" ")) value = value.slice(1);
      dataLines.push(value);
      continue;
    }
    if (rawLine.length > 0) otherLines.push(rawLine);
  }
  return {
    data: dataLines.length === 0 ? undefined : dataLines.join("\n"),
    prefix: otherLines.length === 0 ? "" : `${otherLines.join("\n")}\n`,
  };
}

function toSseDataFrame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}`;
}

function readIndex(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function safeParseRecord(value: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
