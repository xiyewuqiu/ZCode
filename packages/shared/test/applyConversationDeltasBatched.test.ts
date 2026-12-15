import { describe, expect, test } from "vitest";
import {
  applyConversationDelta,
  applyConversationDeltas,
  applyConversationDeltasBatched,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  ConversationDelta,
  ConversationRow,
  ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";

/**
 * applyConversationDeltasBatched 是 applyConversationDeltas 的批次优化版本。
 * 协议注释把它定义为「applyAll(s, coalesce(ds)) 必须与 applyAll(s, ds) 逐字节一致」的裁判关系，
 * 因此这里用同一批 delta 分别跑两条路径，断言结果深度相等——这是引入该优化的前提。
 */

function row(rowId: number, text = `row-${rowId}`): ConversationRow {
  return {
    rowId,
    kind: "assistantText",
    turnId: `turn-${rowId}`,
    createdAt: rowId,
    createdAtSeq: rowId,
    text,
    state: "complete",
  } as ConversationRow;
}

function snapshot(window: ConversationRow[]): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: "session",
    logEpoch: "epoch",
    seq: 1,
    revision: 1,
    control: {
      phase: "running",
      sessionEnded: false,
      canStop: true,
      stopState: "idle",
      stopTargetKind: "unknown",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    rows: {
      window,
      totalCount: window.length,
      firstRowId: window[0]?.rowId ?? null,
    },
  } as unknown as ConversationSnapshot;
}

const append = (rowId: number): ConversationDelta =>
  ({ op: "row.appended", row: row(rowId) }) as ConversationDelta;
const upsert = (rowId: number, text: string): ConversationDelta =>
  ({ op: "row.upserted", row: row(rowId, text) }) as ConversationDelta;
const removeFrom = (fromRowId: number): ConversationDelta =>
  ({ op: "row.removed", fromRowId }) as ConversationDelta;

describe("applyConversationDeltasBatched", () => {
  test("空批次返回入参本身", () => {
    const base = snapshot([row(1), row(2)]);
    expect(applyConversationDeltasBatched(base, [])).toBe(base);
  });

  test("单条 delta 与不可变路径结果一致", () => {
    const base = snapshot([row(1)]);
    const deltas = [append(2)];
    expect(applyConversationDeltasBatched(base, deltas)).toEqual(
      applyConversationDeltas(base, deltas),
    );
  });

  test("批量 append 与逐条 apply 结果一致", () => {
    const base = snapshot([row(1)]);
    const deltas = [append(2), append(3), append(4)];
    expect(applyConversationDeltasBatched(base, deltas)).toEqual(
      applyConversationDeltas(base, deltas),
    );
  });

  test("混合 upsert / append / removed 与逐条 apply 结果一致", () => {
    const base = snapshot([row(1), row(2), row(3)]);
    const deltas = [upsert(2, "changed"), append(4), removeFrom(3)];
    expect(applyConversationDeltasBatched(base, deltas)).toEqual(
      applyConversationDeltas(base, deltas),
    );
  });

  test("整段分支移除与逐条 apply 结果一致", () => {
    const base = snapshot([row(1), row(2), row(3)]);
    const deltas = [upsert(1, "changed"), removeFrom(1)];
    expect(applyConversationDeltasBatched(base, deltas)).toEqual(
      applyConversationDeltas(base, deltas),
    );
  });

  test("upsert 未加载行是 no-op，与逐条行为一致", () => {
    const base = snapshot([row(1), row(2)]);
    const deltas = [upsert(99, "never-loaded")];
    const batched = applyConversationDeltasBatched(base, deltas);
    expect(batched).toEqual(applyConversationDeltas(base, deltas));
    expect(batched.rows.window).toHaveLength(2);
  });

  test("不修改入参快照", () => {
    const base = snapshot([row(1), row(2)]);
    const before = base.rows.window.map((entry) => entry.rowId);
    applyConversationDeltasBatched(base, [append(3), upsert(1, "changed"), removeFrom(2)]);
    expect(base.rows.window.map((entry) => entry.rowId)).toEqual(before);
    expect(base.rows.totalCount).toBe(2);
  });

  test("返回值与入参不共享 window 数组", () => {
    const base = snapshot([row(1)]);
    const next = applyConversationDeltasBatched(base, [append(2)]);
    expect(next.rows.window).not.toBe(base.rows.window);
  });

  test("长窗口大批次仍与逐条 apply 逐字节一致", () => {
    const initial = Array.from({ length: 200 }, (_, index) => row(index + 1));
    const base = snapshot(initial);
    const deltas: ConversationDelta[] = [];
    for (let i = 0; i < 50; i += 1) deltas.push(append(1000 + i));
    for (let i = 0; i < 30; i += 1) deltas.push(upsert(i + 1, `mutated-${i}`));
    deltas.push(removeFrom(150));

    const batched = applyConversationDeltasBatched(base, deltas);
    const sequential = deltas.reduce<ConversationSnapshot>(
      (current, delta) => applyConversationDelta(current, delta),
      base,
    );
    expect(batched).toEqual(sequential);
  });
});
