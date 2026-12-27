import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMessageId, createPartId, createTurnId, type MessageWithParts } from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/index.js";
import type { SessionJournal } from "../src/storage/session-store/journal/index.js";
import { HISTORY_MARKER, messageInput, PARENT_ID as sessionID, sessionInput, SURVIVOR_ID } from "./fixtures/session-transaction-race.js";

const type = "runtime/recovery_checkpoint";
const turnId = createTurnId("checkpoint-turn");
const user = messageInput(sessionID);
user.info.anchor = { origin: "realUser", turnId };
const assistantId = createMessageId("checkpoint-assistant");
const assistant: MessageWithParts = {
  info: {
    id: assistantId, role: "assistant", sessionID, anchor: { turnId }, parentID: user.info.id,
    agent: "agent", mode: "build", time: { created: 2 }, path: { cwd: "/repo", root: "/repo" },
    cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  },
  parts: [{
    id: createPartId("tool-part"), sessionID, messageID: assistantId, type: "tool", tool: "Read", callID: "read",
    state: { status: "running", time: { start: 3 }, input: { path: "PRIVATE_TOOL_INPUT" } },
  }],
};
const usage = {
  id: `usage_tool_${sessionID}_read`, sessionID, turnID: turnId, toolCallID: "read", toolName: "Read",
  readOnly: true, destructive: false, sideEffectScope: "none", status: "running", startedAt: 3,
  approvalStatus: "requested",
} as const;

const roots: string[] = [];
const stores: Awaited<ReturnType<typeof createSqliteSessionStore>>[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(maxJournalEntries = 256) {
  const directory = await mkdtemp(join(tmpdir(), "session-recovery-"));
  roots.push(directory);
  let failAppend = false;
  const open = async () => {
    const store = await createSqliteSessionStore({
      dbPath: join(directory, "session.db"),
      journal: { maxJournalEntries, hooks: { afterAppendSync() {
        if (failAppend) throw new Error("checkpoint append failed");
      } } },
    });
    stores.push(store);
    return store;
  };
  const store = await open();
  await store.createSession(sessionInput(sessionID, directory));
  const journal = (store as unknown as { journal: SessionJournal }).journal;
  const latest = () => journal.loadSessionState(sessionID)!;
  const entries = () => store.sessionEntries({ sessionID, type });
  return { store, latest, entries, open, directory, setFailure(value: boolean) { failAppend = value; } };
}

describe("runtime recovery checkpoint shares the journal transaction", () => {
  it("commits the real message, tool evidence and approval in their own original batches", async () => {
    const { store, latest, entries, setFailure, open } = await fixture();
    const release = await store.registerSessionRuntime(sessionID);
    await store.commitMessageBundle({ sessionID, messages: [user] });
    expect(latest().entries.at(-1)?.ops.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["message.put", "part.put", "session_entry.put"]),
    );
    const first = await entries();
    expect(first).toMatchObject([{ id: `${type}:${sessionID}`, data: {
      version: 1, sessionId: sessionID, journalSeq: latest().lastSeq, branchGeneration: 0,
      turnId, userMessageId: user.info.id, turnStatus: "open", parts: [], usage: [],
    } }]);
    setFailure(true);
    await expect(store.commitMessageBundle({ sessionID, messages: [assistant] })).rejects.toThrow();
    setFailure(false);
    expect(await entries()).toEqual(first);
    expect((await store.messages({ sessionID })).map(({ info }) => info.id)).toEqual([user.info.id]);
    await store.commitMessageBundle({ sessionID, messages: [assistant] });
    await store.upsertToolUsage(usage);
    const checkpoint = await entries();
    expect(checkpoint).toMatchObject([{ data: {
      journalSeq: latest().lastSeq, assistantMessageId: assistantId, assistantStatus: "open",
      // 修复原因（2026-12-28）：检查点保存的是带前缀的部件 ID，不是创建部件时的种子。
      parts: [{ partId: createPartId("tool-part"), toolCallId: "read", tool: "Read", status: "running" }],
      usage: [{ toolCallId: "read", tool: "Read", status: "running", approval: "requested", readOnly: true }],
    } }]);
    expect(latest().entries.at(-1)?.ops.map(({ kind }) => kind)).toEqual(["tool_usage.put", "session_entry.put"]);
    expect(JSON.stringify(checkpoint)).not.toContain(HISTORY_MARKER);
    expect(JSON.stringify(checkpoint)).not.toContain("PRIVATE_TOOL_INPUT");
    await store.upsertToolUsage({ ...usage, outputBytes: 72 });
    expect(await entries()).toEqual(checkpoint);
    const time = (await store.getSession(sessionID))?.time;
    await release();
    store.close();
    const next = await open();
    expect(await next.sessionEntries({ sessionID, type })).toEqual(checkpoint);
    expect((await next.getSession(sessionID))?.time).toEqual(time);
    expect(await next.messages({ sessionID })).toHaveLength(2);
  });

  it("keeps the original terminal evidence through snapshot replacement and rejects entry takeover", async () => {
    const { store, latest, entries, open, directory } = await fixture(1);
    await store.registerSessionRuntime(sessionID);
    await store.commitMessageBundle({ sessionID, messages: [user, assistant] });
    await store.upsertTurnUsage({ sessionID, turnID: turnId, userMessageID: user.info.id,
      status: "cancelled", startedAt: 1, completedAt: 4, cancelledByUser: true });
    const checkpoint = await entries();
    expect(checkpoint).toMatchObject([{ data: { turnStatus: "cancelled", journalSeq: latest().snapshotSeq } }]);
    await store.createSession(sessionInput(SURVIVOR_ID, directory));
    await expect(store.saveSessionEntry({ ...checkpoint[0]!, sessionID: SURVIVOR_ID, type: "other" })).rejects.toThrow();
    await expect(store.saveSessionEntry({ ...checkpoint[0]!, id: "fake" })).rejects.toThrow();
    store.close();
    const next = await open();
    expect(await next.sessionEntries({ sessionID, type })).toEqual(checkpoint);
    expect(await next.sessionEntries({ sessionID: SURVIVOR_ID })).toEqual([]);
  });

  it("does not backfill an unreserved write or a previous branch during ordinary maintenance", async () => {
    const { store, entries } = await fixture();
    await store.commitMessageBundle({ sessionID, messages: [user] });
    expect(await entries()).toEqual([]);
    await store.registerSessionRuntime(sessionID);
    await store.upsertToolUsage(usage);
    expect(await entries()).toEqual([]);
    const next = messageInput(sessionID);
    next.info.id = createMessageId("new-user");
    next.info.anchor = { origin: "realUser", turnId };
    next.parts = [{ id: createPartId("new-user-text"), messageID: next.info.id, sessionID, type: "text", text: "next" }];
    await store.commitMessageBundle({ sessionID, messages: [next] });
    const before = await entries();
    expect(before).toHaveLength(1);
    await store.updateSession({ id: sessionID, revert: { messageID: user.info.id, branchGeneration: 1 } });
    await store.upsertToolUsage({ ...usage, approvalStatus: "allowed" });
    expect(await entries()).toEqual(before);
  });
});
