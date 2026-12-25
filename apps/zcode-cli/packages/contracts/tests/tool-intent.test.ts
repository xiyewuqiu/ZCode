/**
 * Wave 0.1（docs/specs/desktop-agent-evolution.md §5）：`intent` 的契约工具函数。
 *
 * provider 契约投影（registry）与执行期归一化（core executor）都读这里，所以形状与措辞在这里钉死：
 * 补字段不改原 schema、写/执行工具进 required、只读工具只补可选字段、归一化把字段从入参里摘掉。
 */

import { describe, expect, it } from "vitest";
import {
  INVALID_TOOL_INTENT_MESSAGE,
  MISSING_TOOL_INTENT_MESSAGE,
  TOOL_INTENT_FIELD_NAME,
  TOOL_INTENT_PROPERTY_DESCRIPTION,
  inspectToolIntent,
  isToolIntentRequired,
  withToolIntentSchema,
} from "../src/tools/intent.js";

describe("withToolIntentSchema", () => {
  it("adds an optional intent property without touching the source schema", () => {
    const schema = { type: "object" as const, properties: { path: { type: "string" } } };
    const projected = withToolIntentSchema(schema, { required: false });

    expect(projected).not.toBe(schema);
    expect(projected.properties).toMatchObject({
      path: { type: "string" },
      [TOOL_INTENT_FIELD_NAME]: {
        type: "string",
        description: TOOL_INTENT_PROPERTY_DESCRIPTION,
      },
    });
    // 只读工具：字段可见，但不进 required。
    expect(projected.required ?? []).not.toContain(TOOL_INTENT_FIELD_NAME);
    // 共享 schema 常量一字未改（内置工具的 schema 是模块级单例）。
    expect(schema).toEqual({ type: "object", properties: { path: { type: "string" } } });
  });

  it("marks intent required for write/exec contracts and keeps existing required entries", () => {
    const projected = withToolIntentSchema(
      { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      { required: true },
    );
    expect(projected.required).toEqual(["command", TOOL_INTENT_FIELD_NAME]);
  });

  it("leaves non-object schemas and unknown required shapes untouched", () => {
    const scalar = { type: "string" } as const;
    expect(withToolIntentSchema(scalar, { required: true })).toBe(scalar);

    const weird = { type: "object", required: "path" };
    expect(withToolIntentSchema(weird, { required: true })).toBe(weird);
  });
});

describe("inspectToolIntent", () => {
  it("trims the intent and strips it from the execution input", () => {
    expect(inspectToolIntent({ command: "ls", intent: "  list files  " }, { required: true }))
      .toEqual({ status: "ok", input: { command: "ls" }, intent: "list files" });
  });

  it("rejects a missing or blank intent only when the contract requires it", () => {
    expect(inspectToolIntent({ command: "ls" }, { required: true })).toEqual({
      status: "invalid",
      reason: "missing",
      message: MISSING_TOOL_INTENT_MESSAGE,
    });
    expect(inspectToolIntent({ intent: "   " }, { required: false })).toEqual({
      status: "ok",
      input: {},
      intent: undefined,
    });
    expect(inspectToolIntent({ command: "ls" }, { required: false })).toEqual({
      status: "ok",
      input: { command: "ls" },
      intent: undefined,
    });
  });

  it("rejects a non-string intent", () => {
    expect(inspectToolIntent({ intent: 7 }, { required: false })).toEqual({
      status: "invalid",
      reason: "invalid",
      message: INVALID_TOOL_INTENT_MESSAGE,
    });
  });

  it("parses JSON-string inputs and preserves the original string representation", () => {
    expect(
      inspectToolIntent(JSON.stringify({ path: "a.ts", intent: "read a.ts" }), { required: true }),
    ).toEqual({ status: "ok", input: JSON.stringify({ path: "a.ts" }), intent: "read a.ts" });
    expect(inspectToolIntent("{not-json", { required: true })).toEqual({
      status: "ok",
      input: "{not-json",
      intent: undefined,
    });
  });

  it("preserves an intent-free JSON-string input exactly as received", () => {
    const raw = JSON.stringify({ path: "a.ts" });
    expect(inspectToolIntent(raw, { required: false })).toEqual({
      status: "ok",
      input: raw,
      intent: undefined,
    });
  });
});

describe("isToolIntentRequired", () => {
  it("covers world-touching non-read-only tools and excludes read-only / protocol tools", () => {
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "workspace" })).toBe(true);
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "system" })).toBe(true);
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "network" })).toBe(true);
    expect(isToolIntentRequired({ readOnly: true, sideEffectScope: "network" })).toBe(false);
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "session" })).toBe(false);
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "userInteraction" })).toBe(
      false,
    );
  });
});
