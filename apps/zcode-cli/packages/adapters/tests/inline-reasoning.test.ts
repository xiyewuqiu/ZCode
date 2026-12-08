import { describe, expect, it } from "vitest";
import type { ModelStreamEvent } from "@zcode/contracts";
import {
  InlineReasoningStreamFilter,
  splitInlineReasoningText,
} from "../src/model/inline-reasoning.js";

const OPEN = "<" + "think" + ">";
const CLOSE = "</" + "think" + ">";

describe("inline reasoning text", () => {
  it("splits a leading think block from the visible text", () => {
    expect(splitInlineReasoningText(`${OPEN}plan${CLOSE}answer`)).toEqual({
      reasoning: "plan",
      text: "answer",
    });
  });

  it("treats an unclosed leading think block as truncated reasoning", () => {
    expect(splitInlineReasoningText(`${OPEN}plan`)).toEqual({ reasoning: "plan", text: "" });
  });

  it("leaves text without the tag untouched", () => {
    expect(splitInlineReasoningText("plain answer")).toBeUndefined();
  });

  it("does not treat a mid-text tag as reasoning", () => {
    expect(splitInlineReasoningText(`code sample: ${OPEN}x${CLOSE}`)).toBeUndefined();
  });
});

function textStart(id = "text-1"): ModelStreamEvent {
  return { type: "text_start", id };
}

function textDelta(text: string, id = "text-1"): ModelStreamEvent {
  return { type: "text_delta", id, text };
}

function textEnd(id = "text-1"): ModelStreamEvent {
  return { type: "text_end", id };
}

function run(
  events: ModelStreamEvent[],
  options: { hasProviderReasoning?: boolean } = {},
): ModelStreamEvent[] {
  const filter = new InlineReasoningStreamFilter({
    hasProviderReasoning: () => options.hasProviderReasoning === true,
  });
  const output: ModelStreamEvent[] = [];
  for (const event of events) {
    if (event.type === "text_start" || event.type === "text_delta" || event.type === "text_end") {
      output.push(...(filter.handleTextEvent(event) ?? [event]));
    } else {
      output.push(event);
    }
  }
  output.push(...filter.finish());
  return output;
}

describe("inline reasoning stream filter", () => {
  it("handles a think tag split across deltas without leaking it into text", () => {
    const events = run([
      textStart(),
      textDelta("<thi"),
      textDelta("nk>pl"),
      textDelta("an</thi"),
      textDelta("nk>answer"),
      textEnd(),
    ]);

    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      { type: "text_delta", id: "text-1", text: "answer" },
    ]);
    const reasoningText = events
      .filter((event) => event.type === "reasoning_delta")
      .map((event) => (event.type === "reasoning_delta" ? event.text : ""))
      .join("");
    expect(reasoningText).toBe("plan");
    expect(reasoningText).not.toContain("answer");
  });

  it("streams reasoning deltas before the tag closes", () => {
    const events = run([
      textStart(),
      textDelta(`${OPEN}step one `),
      textDelta(`step two${CLOSE}answer`),
    ]);
    const reasoning = events
      .filter((event) => event.type === "reasoning_delta")
      .map((event) => (event.type === "reasoning_delta" ? event.text : ""))
      .join("");
    expect(reasoning).toBe("step one step two");
  });

  it("drops a duplicate think block when the provider already sent reasoning", () => {
    const events = run(
      [textStart(), textDelta(`${OPEN}duplicate${CLOSE}answer`)],
      { hasProviderReasoning: true },
    );
    expect(events.some((event) => event.type === "reasoning_delta")).toBe(false);
    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      { type: "text_delta", id: "text-1", text: "answer" },
    ]);
  });

  it("passes ordinary text through unchanged", () => {
    const events = run([textStart(), textDelta("hello"), textDelta(" world"), textEnd()]);
    expect(events).toEqual([
      { type: "text_start", id: "text-1" },
      { type: "text_delta", id: "text-1", text: "hello" },
      { type: "text_delta", id: "text-1", text: " world" },
      { type: "text_end", id: "text-1" },
    ]);
  });

  it("keeps an unclosed think block as reasoning at stream end", () => {
    const events = run([textStart(), textDelta(`${OPEN}still thinking`)]);
    expect(events.filter((event) => event.type === "text_delta")).toEqual([]);
    const reasoning = events
      .filter((event) => event.type === "reasoning_delta")
      .map((event) => (event.type === "reasoning_delta" ? event.text : ""))
      .join("");
    expect(reasoning).toBe("still thinking");
  });
});
