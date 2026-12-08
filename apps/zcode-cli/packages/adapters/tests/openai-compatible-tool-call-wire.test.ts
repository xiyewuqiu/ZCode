import { jsonSchema, streamText, tool } from "ai";
import type { TextStreamPart, ToolSet } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeChatCompletionJson } from "../src/model/openai-compatible-stream-compat.js";
import { TestProviderConfigFixture } from "./test-provider-config.js";

interface StreamedToolCall {
  id?: string;
  input?: unknown;
  name?: string;
}

interface StreamedToolCallResult {
  calls: StreamedToolCall[];
  errors: unknown[];
  reasoning: string;
}

const anyObjectSchema = jsonSchema<Record<string, unknown>>({ type: "object" });
const tools = {
  Bash: tool({ description: "Run a command", inputSchema: anyObjectSchema }),
  Grep: tool({ description: "Search files", inputSchema: anyObjectSchema }),
  Read: tool({ description: "Read a file", inputSchema: anyObjectSchema }),
};

function chunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): Record<string, unknown> {
  return {
    choices: [{ delta, finish_reason: finishReason, index: 0 }],
    created: 1,
    id: "chatcmpl-test",
    model: "test-model",
    object: "chat.completion.chunk",
  };
}

function sseResponse(chunks: Record<string, unknown>[]): Response {
  const frames = chunks.map((value) => `data: ${JSON.stringify(value)}`).join("\n\n");
  return new Response(`${frames}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function registry() {
  return new TestProviderConfigFixture({
    env: {},
    providers: {
      compatible: {
        apiKey: "test-key",
        baseURL: "https://api.example.test/v1",
        kind: "openai-compatible",
      },
    },
  });
}

async function collect(result: {
  fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
}): Promise<StreamedToolCallResult> {
  const calls: StreamedToolCall[] = [];
  const errors: unknown[] = [];
  let reasoning = "";
  for await (const part of result.fullStream) {
    if (part.type === "tool-call") {
      calls.push({ id: part.toolCallId, input: part.input, name: part.toolName });
    } else if (part.type === "tool-error") {
      errors.push(part.error);
    } else if (part.type === "reasoning-delta") {
      const record = part as unknown as { delta?: unknown; text?: unknown };
      reasoning += typeof record.text === "string"
        ? record.text
        : typeof record.delta === "string"
          ? record.delta
          : "";
    }
  }
  return { calls, errors, reasoning };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openai-compatible streaming tool_calls", () => {
  it("merges interleaved parallel tool calls by index", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              function: { arguments: '{"pa', name: "Read" },
              id: "call_a",
              index: 0,
              type: "function",
            },
          ],
        }),
        chunk({
          tool_calls: [
            {
              function: { arguments: '{"pa', name: "Grep" },
              id: "call_b",
              index: 1,
              type: "function",
            },
          ],
        }),
        chunk({ tool_calls: [{ function: { arguments: 'th":"a"}' }, index: 0 }] }),
        chunk({ tool_calls: [{ function: { arguments: 'ttern":"b"}' }, index: 1 }] }),
        chunk({}, "tool_calls"),
      ]),
    );

    const { calls, errors } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(errors).toEqual([]);
    expect(calls).toEqual([
      { id: "call_a", input: { path: "a" }, name: "Read" },
      { id: "call_b", input: { pattern: "b" }, name: "Grep" },
    ]);
  });

  it("merges chunks that only repeat the tool-call id (no index)", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          tool_calls: [
            { function: { arguments: '{"path":', name: "Read" }, id: "call_x", type: "function" },
          ],
        }),
        chunk({ tool_calls: [{ function: { arguments: '"/a"' }, id: "call_x" }] }),
        chunk({ tool_calls: [{ function: { arguments: "}" }, id: "call_x" }] }),
        chunk({}, "tool_calls"),
      ]),
    );

    const { calls, errors } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(errors).toEqual([]);
    expect(calls).toEqual([{ id: "call_x", input: { path: "/a" }, name: "Read" }]);
  });

  it("splits parallel calls that a gateway flattened onto index 0", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              function: { arguments: '{"path":', name: "Read" },
              id: "call_a",
              index: 0,
              type: "function",
            },
          ],
        }),
        chunk({
          tool_calls: [
            {
              function: { arguments: '{"pattern":', name: "Grep" },
              id: "call_b",
              index: 0,
              type: "function",
            },
          ],
        }),
        chunk({ tool_calls: [{ function: { arguments: '"/x"}' }, id: "call_a", index: 0 }] }),
        chunk({ tool_calls: [{ function: { arguments: '"/y"}' }, id: "call_b", index: 0 }] }),
        chunk({}, "tool_calls"),
      ]),
    );

    const { calls, errors } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(errors).toEqual([]);
    expect(calls).toEqual([
      { id: "call_a", input: { path: "/x" }, name: "Read" },
      { id: "call_b", input: { pattern: "/y" }, name: "Grep" },
    ]);
  });

  it("holds argument chunks until the first chunk with id and name arrives", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({ tool_calls: [{ function: { arguments: '{"path":"/a"}' }, index: 0 }] }),
        chunk({
          tool_calls: [{ function: { name: "Read" }, id: "call_z", index: 0, type: "function" }],
        }),
        chunk({}, "tool_calls"),
      ]),
    );

    const { calls, errors } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(errors).toEqual([]);
    expect(calls).toEqual([{ id: "call_z", input: { path: "/a" }, name: "Read" }]);
  });

  it("repairs invalid escapes in streamed arguments", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              function: { arguments: '{"path":"C:\\Users\\me"}', name: "Read" },
              id: "call_path",
              index: 0,
              type: "function",
            },
          ],
        }),
        chunk({}, "tool_calls"),
      ]),
    );

    const { calls, errors } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(errors).toEqual([]);
    expect(calls).toEqual([{ id: "call_path", input: { path: "C:\\Users\\me" }, name: "Read" }]);
  });

  it("closes a truncated argument object before the finish frame", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              function: { arguments: '{"path":"/tmp/a"', name: "Read" },
              id: "call_truncated",
              index: 0,
              type: "function",
            },
          ],
        }),
        chunk({}, "tool_calls"),
      ]),
    );

    const { calls, errors } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(errors).toEqual([]);
    expect(calls).toEqual([{ id: "call_truncated", input: { path: "/tmp/a" }, name: "Read" }]);
  });

  it("supplies empty arguments for a tool call that never sent any", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          tool_calls: [
            { function: { name: "Read" }, id: "call_empty", index: 0, type: "function" },
          ],
        }),
        chunk({}, "tool_calls"),
      ]),
    );

    const { calls, errors } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(errors).toEqual([]);
    expect(calls).toEqual([{ id: "call_empty", input: {}, name: "Read" }]);
  });

  it("does not duplicate reasoning when the gateway sends reasoning_content and reasoning", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({ reasoning_content: "think", reasoning: "think" }),
        chunk({ content: "answer" }),
        chunk({}, "stop"),
      ]),
    );

    const { reasoning } = await collect(
      streamText({ model: registry().resolve("compatible/test-model").model, prompt: "go", tools }),
    );

    expect(reasoning).toBe("think");
  });
});

describe("openai-compatible non-streaming tool_calls", () => {
  it("serializes object arguments and dedupes reasoning fields", () => {
    const body = {
      choices: [
        {
          finish_reason: "tool_calls",
          index: 0,
          message: {
            content: null,
            reasoning: "think",
            reasoning_content: "think",
            role: "assistant",
            tool_calls: [
              {
                function: { arguments: { path: "/a" }, name: "Read" },
                id: "call_n",
                type: "function",
              },
            ],
          },
        },
      ],
    };

    const normalized = normalizeChatCompletionJson(body) as
      | { choices: Array<{ message?: Record<string, unknown> }> }
      | undefined;
    expect(normalized).toBeDefined();
    const message = normalized?.choices[0]?.message;
    expect(message).toMatchObject({
      reasoning_content: "think",
      tool_calls: [{ function: { arguments: '{"path":"/a"}', name: "Read" } }],
    });
    expect(message).not.toHaveProperty("reasoning");
  });

  it("leaves well-formed responses untouched", () => {
    const body = {
      choices: [
        {
          finish_reason: "tool_calls",
          index: 0,
          message: {
            role: "assistant",
            tool_calls: [
              {
                function: { arguments: '{"path":"/a"}', name: "Read" },
                id: "call_n",
                type: "function",
              },
            ],
          },
        },
      ],
    };
    expect(normalizeChatCompletionJson(body)).toBeUndefined();
  });
});
