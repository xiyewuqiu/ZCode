import assert from "node:assert/strict";
import test from "node:test";
import type { KeyEvent } from "@mbears/opentui-core";
import { getZCodeCopy } from "@zcode/i18n";
import { filterSelectionItems, handleSelectionKey } from "../src/app-input.js";
import type { SelectionState } from "../src/app-model.js";
import {
  buildSelectionPreview,
  SELECTION_PREVIEW_MAX_LINES,
} from "../src/app-selection-preview.js";
import { SelectionPanel } from "../src/app-selection-panel.js";
import { displayWidth } from "../src/app-terminal-width.js";
import type { TuiSelectionItem } from "../src/types.js";

// /resume 预览的边界：只读投影，不改选择/排序/恢复语义。规则见
// docs/specs/tui-math-resume.md「/resume 只读预览」。

const EN_COPY = getZCodeCopy("en-US").tui;

test("projects message preview entries with time, role and summary", () => {
  const preview = buildSelectionPreview({
    contentWidth: 80,
    items: [
      resumeItem({
        preview: [
          { role: "user", text: "Fix the parser", time: "10:24" },
          { role: "agent", text: "Patched app-math.ts", time: "10:26" },
        ],
      }),
    ],
    selectedIndex: 0,
  });

  assert.deepEqual(preview, { lines: ["10:24 · user · Fix the parser", "10:26 · agent · Patched app-math.ts"] });
});

test("renders the selected item preview inside the panel", () => {
  const panel = SelectionPanel({
    contentWidth: 72,
    copy: EN_COPY,
    selection: {
      ...resumeSelection,
      items: [
        resumeItem({ id: "sess_1", primary: "Session 1", preview: [{ role: "user", text: "First session" }] }),
        resumeItem({
          id: "sess_2",
          primary: "Session 2",
          preview: [{ role: "agent", text: "Second session preview", time: "11:05" }],
        }),
      ],
      selectedIndex: 1,
    },
  });

  const texts = collectTextNodes(panel).map((node) => node.text);
  assert.ok(texts.includes("11:05 · agent · Second session preview"));
  assert.equal(texts.includes("user · First session"), false);
  assert.ok(texts.includes("Session 2"));
});

test("falls back to existing session metadata when no message preview is provided", () => {
  const panel = SelectionPanel({
    contentWidth: 72,
    copy: EN_COPY,
    selection: {
      ...resumeSelection,
      items: [
        resumeItem({
          id: "sess_meta",
          meta: "2026-12-26 10:24 | root",
          primary: "Metadata only",
          secondary: "sess_meta | /work/repo",
        }),
      ],
      selectedIndex: 0,
    },
  });

  const texts = collectTextNodes(panel).map((node) => node.text);
  assert.ok(texts.includes("sess_meta | /work/repo"));
  assert.ok(texts.includes("2026-12-26 10:24 | root"));
});

test("ignores selections whose items carry only one metadata field", () => {
  assert.equal(
    buildSelectionPreview({
      contentWidth: 72,
      items: [resumeItem({ meta: undefined, secondary: "sess_x | /work/repo" })],
      selectedIndex: 0,
    }),
    undefined,
  );
});

test("renders no preview block for empty history", () => {
  const panel = SelectionPanel({
    contentWidth: 72,
    copy: EN_COPY,
    selection: { ...resumeSelection, items: [], selectedIndex: 0 },
  });

  const texts = collectTextNodes(panel).map((node) => node.text);
  assert.ok(texts.includes("No saved sessions found for this directory."));
  assert.equal(texts.length, 3); // prompt + helper + empty message
});

test("renders no preview block while an input or pending row owns the panel", () => {
  const pendingSelection: SelectionState = {
    ...resumeSelection,
    pending: {
      command: "/resume sess_1",
      help: "Esc cancels and returns to the list.",
      itemId: "sess_1",
      primary: "Resuming",
      status: "Waiting...",
    },
  };
  const preview = buildSelectionPreview({
    contentWidth: 72,
    items: pendingSelection.items,
    selectedIndex: 0,
  });

  assert.ok(preview);
  const texts = collectTextNodes(
    SelectionPanel({ contentWidth: 72, copy: EN_COPY, selection: pendingSelection }),
  ).map((node) => node.text);
  assert.ok(texts.includes("Resuming"));
  assert.equal(texts.some((text) => text.includes("10:24 · user")), false);
});

test("truncates long preview text to the panel content width", () => {
  const longText = "x".repeat(400);
  const preview = buildSelectionPreview({
    contentWidth: 24,
    items: [resumeItem({ preview: [{ role: "user", text: longText }] })],
    selectedIndex: 0,
  });

  assert.ok(preview);
  const line = preview.lines[0];
  assert.ok(line.endsWith("..."));
  assert.ok(displayWidth(line) <= 24);
});

test("normalizes multi-line summaries and caps the preview line count", () => {
  const preview = buildSelectionPreview({
    contentWidth: 80,
    items: [
      resumeItem({
        preview: [
          { role: "user", text: "line one\nline two" },
          ...Array.from({ length: 4 }, (_, index) => ({ text: `extra ${index}` })),
        ],
      }),
    ],
    selectedIndex: 0,
  });

  assert.ok(preview);
  assert.equal(preview.lines.length, SELECTION_PREVIEW_MAX_LINES);
  assert.equal(preview.lines[0], "user · line one line two");
  assert.deepEqual(preview.lines.slice(1), ["extra 0", "extra 1", "extra 2"]);
});

test("preview never changes filtering, selection order or the resumed command", () => {
  const items = [
    resumeItem({ id: "sess_1", primary: "Alpha", preview: [{ role: "user", text: "a" }] }),
    resumeItem({ id: "sess_2", primary: "Beta" }),
    resumeItem({ id: "sess_3", primary: "Gamma", preview: [{ role: "user", text: "g" }] }),
  ];
  const withPreview: SelectionState = { ...resumeSelection, items, selectedIndex: 2 };
  const withoutPreview: SelectionState = {
    ...resumeSelection,
    items: items.map(({ preview: _preview, ...item }) => item),
    selectedIndex: 2,
  };

  assert.deepEqual(
    filterSelectionItems(withPreview).map((item) => item.id),
    filterSelectionItems(withoutPreview).map((item) => item.id),
  );

  const rowTexts = (selection: SelectionState) =>
    collectTextNodes(SelectionPanel({ contentWidth: 72, copy: EN_COPY, selection }))
      .map((node) => node.text)
      .filter((text) => text === "Alpha" || text === "Beta" || text === "Gamma");
  assert.deepEqual(rowTexts(withPreview), rowTexts(withoutPreview));

  const submissions: string[] = [];
  let selection: SelectionState | undefined = withPreview;
  handleSelectionKey(
    key("return"),
    withPreview,
    (next) => {
      selection = typeof next === "function" ? next(selection) : next;
    },
    () => undefined,
    async (value) => {
      submissions.push(value);
    },
  );

  assert.equal(selection, undefined);
  assert.deepEqual(submissions, ["/resume sess_3"]);
});

const resumeSelection: SelectionState = {
  emptyMessage: "No saved sessions found for this directory.",
  filter: "",
  help: "Type to filter, Up/Down choose, Enter resumes, Esc cancels",
  items: [resumeItem({})],
  prompt: "Choose a session to resume.",
  selectedIndex: 0,
  title: "Resume Session",
};

function resumeItem(overrides: Partial<TuiSelectionItem> & { id?: string }): TuiSelectionItem {
  const id = overrides.id ?? "sess_workflow";
  return {
    command: `/resume ${id}`,
    id,
    keywords: ["/work/repo"],
    meta: "2026-12-26 10:24 | root",
    primary: "Metadata only",
    secondary: `${id} | /work/repo`,
    ...overrides,
  };
}

function key(name: string, overrides: Partial<KeyEvent> = {}): KeyEvent {
  return {
    ctrl: false,
    meta: false,
    name,
    sequence: name,
    shift: false,
    ...overrides,
  } as KeyEvent;
}

function collectTextNodes(node: unknown): Array<{ style: Record<string, unknown>; text: string }> {
  const nodes: ReturnType<typeof collectTextNodes> = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    if (typeof value !== "object" || value === null || !("props" in value)) return;
    const element = value as {
      props?: {
        children?: unknown;
        style?: Record<string, unknown>;
      };
      type?: unknown;
    };
    if (typeof element.type === "function") {
      visit(element.type(element.props));
      return;
    }
    if (element.type === "text") {
      nodes.push({
        style: element.props?.style ?? {},
        text: collectTextLines(element.props?.children).join(""),
      });
    }
    visit(element.props?.children);
  };

  visit(node);
  return nodes;
}

function collectTextLines(node: unknown): string[] {
  const lines: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      lines.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    if (typeof value === "object" && value !== null && "props" in value) {
      const element = value as { props?: { children?: unknown } };
      visit(element.props?.children);
    }
  };

  visit(node);
  return lines;
}
