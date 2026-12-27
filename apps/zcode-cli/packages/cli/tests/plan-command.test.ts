import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { run } from "../src/run.js";
import {
  PlanConflictError,
  PlanValidationError,
  buildPlanGraph,
  createFilePlanStore,
  readyTaskIds,
  topologicalOrder,
  validatePlan,
  type PlanDocument,
  type PlanEvidence,
  runPlanCommand,
  type PlanCommandDependencies,
  type PlanWorkflowInput,
  type PlanTask,
} from "../src/workflow-plan/index.js";

const now = "2026-12-26T00:00:00.000Z";
const owner = { actorId: "agent-a", planId: "release", taskId: "prepare" };
const task = (id: string, dependsOn: string[] = []): PlanTask => ({
  id, title: id, dependsOn, status: "pending", evidence: [],
});
const file: PlanEvidence = {
  id: "check-a", kind: "file", value: "result.txt", verified: true, recordedAt: now,
};

function plan(overrides: Partial<PlanDocument> = {}): PlanDocument {
  return {
    schema: "zcode.plan", schemaVersion: 1, planId: "release", version: 1,
    title: "Release", objective: "Ship the release", createdAt: now, updatedAt: now,
    tasks: [{ ...task("prepare"), evidenceRequired: true }, task("verify", ["prepare"])],
    ...overrides,
  };
}

async function fixture(t: test.TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "zcode-plan-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const store = createFilePlanStore(cwd);
  const output: string[] = [];
  const errors: string[] = [];
  const command = (args: string[], deps: PlanCommandDependencies = {}, json = true) =>
    runPlanCommand({
      cwd, json,
      stdout: { write: (value) => output.push(value) }, stderr: { write: (value) => errors.push(value) },
    }, args, deps);
  return { cwd, store, output, errors, command };
}

const conflict = (reason: string, expectedVersion: number, actualVersion: number | null) =>
  (error: unknown) => error instanceof PlanConflictError && error.reason === reason &&
    error.details.expectedVersion === expectedVersion && error.details.actualVersion === actualVersion;

test("invalid DAG edges, cycles, status and unsafe snapshot versions have stable diagnostics", () => {
  for (const [tasks, code] of [
    [[task("a", ["missing"])], "missing_dependency"],
    [[task("a", ["a"])], "self_dependency"],
    [[task("a"), task("a")], "duplicate_task"],
    [[task("a"), task("b", ["a", "a"])], "duplicate_dependency"],
    [[task("a", ["b"]), task("b", ["a"])], "cycle"],
    [[task("a"), { ...task("b", ["a"]), status: "claimed", claim: { actorId: "b", claimedAt: now } }], "unresolved_dependency"],
    [[{ ...task("a"), status: "completed" }], "evidence_required"],
    [[{ ...task("a"), status: "failed" }], "invalid_claim"],
  ] as const) {
    const result = validatePlan({ ...plan(), tasks });
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.issues.some((entry) => entry.code === code && entry.path && entry.message));
  }
  assert.throws(() => topologicalOrder(buildPlanGraph(plan({ tasks: [task("a", ["a"])] }))), PlanValidationError);
  for (const invalid of [null, plan({ tasks: [] }), plan({ version: 2 ** 53 }), plan({ planId: "../escape" }),
    plan({ planId: "NUL" }), plan({ planId: "release.json" }), plan({ tasks: [{ ...task("a"), evidence: [file] }] })]) {
    assert.equal(validatePlan(invalid).ok, false);
  }
});

test("dispatch receipts and workflow evidence must agree on state, run and sequence", () => {
  const completedTask: PlanTask = {
    ...task("prepare"),
    status: "completed",
    claim: { actorId: owner.actorId, claimedAt: now },
    dispatch: { id: "dispatch-1", version: 1, runId: "run-1", sequence: 3, reportSequence: 2 },
    evidence: [{ id: "dispatch-1", kind: "workflow", value: "run-1", verified: true, recordedAt: now }],
  };
  const valid = plan({ version: 3, tasks: [completedTask, task("verify", ["prepare"])] });
  assert.equal(validatePlan(valid).ok, true);
  assert.equal(validatePlan(plan({ version: 3, tasks: [completedTask, { ...completedTask, id: "other" }] })).ok, false);
  for (const forged of [
    { ...completedTask, evidence: [{ ...completedTask.evidence[0]!, id: "foreign-dispatch" }] },
    { ...completedTask, checkpoint: { summary: "late", version: 2, recordedAt: now } },
    { ...completedTask, dispatch: { ...completedTask.dispatch, sequence: 0 } },
    { ...completedTask, dispatch: { ...completedTask.dispatch, reportSequence: 3 } },
    { ...completedTask, dispatch: { ...completedTask.dispatch, resumable: true } },
    { ...completedTask, evidence: [...completedTask.evidence, { id: "manual", kind: "note" as const, value: "done", verified: false, recordedAt: now }] },
  ]) {
    assert.equal(validatePlan({ ...valid, tasks: [forged, task("verify", ["prepare"])] }).ok, false);
  }
  const failedWithoutResumable: PlanTask = {
    ...task("prepare"),
    status: "failed",
    claim: { actorId: owner.actorId, claimedAt: now },
    failure: { reason: "stopped", version: 2, recordedAt: now },
    dispatch: { id: "dispatch-1", version: 1, runId: "run-1", sequence: 3 },
    evidence: [],
  };
  assert.equal(validatePlan({ ...valid, tasks: [failedWithoutResumable] }).ok, false);
  const failed = { ...failedWithoutResumable, dispatch: { ...failedWithoutResumable.dispatch, resumable: true } };
  assert.equal(validatePlan({ ...valid, tasks: [failed] }).ok, true);
  assert.equal(validatePlan({ ...valid, tasks: [{ ...failed, failure: { ...failed.failure, version: 3 } }] }).ok, false);
});

test("graph projection validates the whole DAG before exposing ready tasks and preserves layer order", () => {
  for (const tasks of [
    [], [task("a"), task("a")], [task("a", ["missing"])], [task("a", ["a"])],
    [task("a"), task("b", ["a", "a"])],
    [task("independent"), task("a", ["b"]), task("b", ["a"])],
  ]) {
    assert.throws(() => readyTaskIds(buildPlanGraph(plan({ tasks }))), PlanValidationError);
  }
  const graph = buildPlanGraph(plan({ tasks: [task("x", ["b"]), task("a"), task("y", ["a"]), task("b")] }));
  assert.deepEqual(readyTaskIds(graph), ["a", "b"]);
  assert.deepEqual(topologicalOrder(graph), ["a", "b", "x", "y"]);
  const tasks = Array.from({ length: 12_000 }, (_, i) => task(`${i}`, i ? [`${i - 1}`] : [])).reverse();
  assert.equal(validatePlan(plan({ tasks })).ok, true);
});

test("create accepts a clean definition, rejects fake state and never repairs corrupted snapshots", async (t) => {
  const { cwd, store, command, output } = await fixture(t);
  const source = join(cwd, "source.json");
  await writeFile(source, JSON.stringify({ ...plan({ version: 0 }), tasks: [{ id: "a", title: "A" }] }));
  assert.equal(await command(["create", source]), 0);
  assert.equal(await command(["validate", "release"]), 0);
  assert.deepEqual(JSON.parse(output[1]!).readyTaskIds, ["a"]);
  assert.equal(await command(["show", "release"]), 0);
  assert.equal(JSON.parse(output[2]!).version, 1);
  await assert.rejects(store.create(plan()), conflict("task_conflict", 0, 1));
  await assert.rejects(store.create(plan({ planId: "seed", tasks: [
    { ...task("a"), status: "completed", claim: { actorId: "b", claimedAt: now }, evidence: [file] },
  ] })), PlanValidationError);
  await writeFile(store.planPath("release"), JSON.stringify(plan({ planId: "elsewhere" })));
  await assert.rejects(store.read("release"), PlanValidationError);
  await writeFile(store.planPath("release"), "{");
  assert.equal(await command(["show", "release"]), 1);
  assert.equal(await command(["validate", "missing"]), 1);
  assert.equal(await readFile(store.planPath("release"), "utf8"), "{");
});

test("independent writers race on one CAS; lock, stale same-owner and conflicting claims never advance it", async (t) => {
  const { store, cwd } = await fixture(t);
  await store.create(plan());
  const second = createFilePlanStore(cwd);
  await assert.rejects(store.claim({ ...owner, taskId: "verify", expectedVersion: 1 }), conflict("not_claimable", 1, 1));
  const lock = `${store.planPath("release")}.lock`;
  await writeFile(lock, "busy");
  await assert.rejects(store.claim({ ...owner, expectedVersion: 1 }), conflict("lock_unavailable", 1, null));
  await rm(lock);
  const race = await Promise.allSettled([store, second].map((writer) => writer.claim({ ...owner, expectedVersion: 1 })));
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(race.some((r) => r.status === "rejected" && r.reason instanceof PlanConflictError));
  await assert.rejects(second.claim({ ...owner, expectedVersion: 1 }), conflict("version_conflict", 1, 2));
  assert.equal((await second.claim({ ...owner, expectedVersion: 2 })).plan.version, 2);
  await assert.rejects(store.claim({ ...owner, actorId: "other", expectedVersion: 2 }), conflict("task_conflict", 2, 2));
});

test("amend rejects duplicate operations, hidden state, non-pending edits, cycles and stale versions atomically", async (t) => {
  const { store, cwd, command } = await fixture(t);
  await store.create(plan());
  await assert.rejects(store.amend({ ...owner, expectedVersion: 1, patch: {
    reason: "cycle", updateTasks: [{ id: "prepare", dependsOn: ["verify"] }],
  } }), PlanValidationError);
  await store.claim({ ...owner, expectedVersion: 1 });
  await assert.rejects(store.amend({ ...owner, expectedVersion: 1, patch: { reason: "stale", title: "lost" } }),
    conflict("version_conflict", 1, 2));
  const path = join(cwd, "patch.json");
  const before = await readFile(store.planPath("release"), "utf8");
  for (const patch of [
    { removeTaskIds: ["verify", "verify"] }, { updateTasks: [{ id: "verify", title: "x" }, { id: "verify", title: "y" }] },
    { updateTasks: [{ id: "verify", status: "completed" }] }, { updateTasks: [{ id: "verify", dependsOn: "prepare" }] },
    { updateTasks: [{ id: "prepare", title: "claimed" }] }, { addTasks: [null] }, { removeTaskIds: "verify" },
    { removeTaskIds: ["verify"], addTasks: [task("verify")] }, { addTasks: [{ ...task("z"), claim: {} }] },
    { addTasks: [task("z"), task("z")] }, { title: "Release" }, { reason: "" },
  ]) {
    await writeFile(path, JSON.stringify({ reason: "change", ...patch }));
    assert.equal(await command(["amend", "release", path, "2", "editor"]), 1);
    assert.equal(await readFile(store.planPath("release"), "utf8"), before);
  }
  await writeFile(path, JSON.stringify({ reason: "more", addTasks: [{ id: "z", title: "Extra" }] }));
  assert.equal(await command(["amend", "release", path, "2", "editor"]), 0);
  assert.equal((await store.read("release")).version, 3);
});

test("checkpoint and failure survive reopening; only confirmed owner recovery and real evidence unblock dependents", async (t) => {
  const { cwd, store, command } = await fixture(t);
  await store.create(plan());
  const step = (op: string, version: number, text: string, actor = owner.actorId) =>
    command([op, owner.planId, owner.taskId, actor, `${version}`, text]);
  assert.equal(await command(["claim", "release", "prepare", owner.actorId, "1"]), 0);
  assert.equal(await step("checkpoint", 2, ""), 1);
  assert.equal((await store.read("release")).version, 2);
  assert.equal(await step("checkpoint", 2, "half", "other"), 1);
  assert.equal(await step("checkpoint", 2, "half"), 0);
  assert.equal(await step("fail", 2, "late"), 1);
  assert.equal(await step("fail", 3, "interrupted"), 0);
  const reopened = createFilePlanStore(cwd);
  const failed = await reopened.read("release");
  assert.equal(failed.tasks[0]?.failure?.reason, "interrupted");
  assert.equal(failed.tasks[0]?.checkpoint?.version, 3);
  assert.deepEqual(readyTaskIds(buildPlanGraph(failed)), []);
  assert.equal(await step("recover", 4, "retry"), 1);
  assert.equal(await step("recover", 4, "confirmed-safe", "other"), 1);
  assert.equal(await step("recover", 4, "confirmed-safe"), 0);
  assert.equal((await reopened.read("release")).tasks[0]?.checkpoint?.summary, "half");
  const complete = (evidence: PlanEvidence[]) => reopened.complete({ ...owner, expectedVersion: 5, evidence });
  await assert.rejects(complete([]), conflict("evidence_required", 5, 5));
  await assert.rejects(complete([file]));
  await writeFile(join(cwd, file.value), "actual result");
  for (const evidence of [[file, file], [{ ...file, value: "../outside" }], [{ ...file, value: "." }],
    [{ ...file, kind: "note" }], [{ ...file, kind: "workflow" }], [{ ...file, kind: "command" }]] as PlanEvidence[][]) {
    await assert.rejects(complete(evidence));
  }
  await assert.rejects(store.complete({ ...owner, actorId: "other", expectedVersion: 5, evidence: [file] }),
    conflict("not_completable", 5, 5));
  const path = join(cwd, "evidence.json");
  await writeFile(path, JSON.stringify({ evidence: [file] }));
  assert.equal(await step("complete", 5, path), 0);
  const done = await reopened.read("release");
  assert.equal(done.version, 6);
  assert.equal(done.tasks[0]?.evidence[0]?.value, file.value);
  assert.deepEqual(readyTaskIds(buildPlanGraph(done)), ["verify"]);
});

test("lane admission uses the same DAG as validate and holds through failure and recovery", async (t) => {
  const { store, cwd, command, output } = await fixture(t);
  const second = createFilePlanStore(cwd);
  const laneTask = (id: string) => ({ ...task(id), lane: "release" });
  const tasks = [laneTask("prepare"), laneTask("review"), task("docs"), task("join", ["prepare", "review"])];
  await store.create(plan({ tasks }));
  const ready = async () => readyTaskIds(buildPlanGraph(await second.read("release")));
  assert.deepEqual(await ready(), ["prepare", "review", "docs"]);
  const claims = [owner, { ...owner, taskId: "review", actorId: "agent-b" }];
  const race = await Promise.allSettled([store, second].map((writer, index) =>
    writer.claim({ ...claims[index]!, expectedVersion: 1 })));
  assert.equal(race.filter((result) => result.status === "fulfilled").length, 1);
  const winner = race[0]!.status === "fulfilled" ? 0 : 1;
  const active = claims[winner]!;
  const blocked = claims[1 - winner]!;
  assert.deepEqual(await ready(), ["docs"]);
  await assert.rejects(second.claim({ ...blocked, expectedVersion: 2 }), conflict("not_claimable", 2, 2));
  assert.equal((await second.claim({ ...active, expectedVersion: 2 })).plan.version, 2);
  assert.equal((await second.read("release")).tasks.find((entry) => entry.id === blocked.taskId)?.status, "pending");
  await store.claim({ ...owner, taskId: "docs", expectedVersion: 2 });
  await second.fail({ ...active, expectedVersion: 3, reason: "interrupted" });
  assert.equal(await command(["validate", "release"]), 0);
  assert.deepEqual(JSON.parse(output.at(-1)!).readyTaskIds, []);
  let launches = 0;
  await assert.rejects(store.runWorkflow({ ...blocked, expectedVersion: 4 }, async () => {
    launches++;
    return {};
  }), conflict("not_claimable", 4, 4));
  assert.equal(launches, 0);
  await store.recover({ ...active, expectedVersion: 4, confirmation: "confirmed-safe" });
  assert.deepEqual(await ready(), []);
  await store.complete({ ...active, expectedVersion: 5, evidence: [{ ...file, kind: "note", verified: false }] });
  assert.deepEqual(await ready(), [blocked.taskId]);
  await second.amend({ ...owner, expectedVersion: 6, patch: {
    reason: "separate", updateTasks: [{ id: blocked.taskId, lane: "independent" }],
  } });
  assert.equal((await store.read("release")).tasks.find((entry) => entry.id === blocked.taskId)?.lane, "independent");
});

test("corrupt ownership, evidence order and checkpoint handoffs cannot become runnable", () => {
  const claim = { actorId: "a", claimedAt: now };
  const active: PlanTask = { ...task("a"), lane: "lane", status: "claimed", claim };
  const collision = plan({ version: 5, tasks: [active, { ...active, id: "b" }] });
  assert.throws(() => buildPlanGraph(collision), PlanValidationError);
  const result = validatePlan(collision);
  assert.ok(!result.ok && result.issues.some((issue) => issue.code === "lane_conflict"));
  const checkpoint = { version: 4, summary: "state", recordedAt: now };
  const complete: PlanTask = { ...active, status: "completed", evidence: [file], completedVersion: 5 };
  for (const tasks of [
    [{ ...active, lane: " lane" }], [{ ...active, id: "a " }],
    [{ ...active, checkpoint: { ...checkpoint, fromActorId: "a" } }],
    [{ ...active, completedVersion: 2 }], [{ ...complete, completedVersion: 10 }],
    [{ ...complete, completedVersion: 4, checkpoint }],
    [complete, { ...active, id: "b", dependsOn: ["a"], checkpoint }],
    [complete, { ...active, id: "b", dependsOn: ["a"], dispatch: { id: "d", version: 5 } }],
  ]) assert.equal(validatePlan(plan({ version: 9, tasks })).ok, false);
});

test("checkpoint handoff is one CAS; only the recipient can publish evidence and unblock the next lane", async (t) => {
  const { store, cwd, command } = await fixture(t);
  const peer = createFilePlanStore(cwd);
  const next = { ...owner, actorId: "agent-b" };
  const { path } = await store.create(plan({ tasks: [
    { ...task("prepare"), lane: "build", evidenceRequired: true },
    { ...task("verify", ["prepare"]), lane: "review" }, task("private-sibling"),
  ] }));
  await store.claim({ ...owner, expectedVersion: 1 });
  const transfer = (actor: string, to: string) => command(["checkpoint", "release", "prepare", actor, "2", "prefix", to]);
  assert.equal(await transfer("stranger", next.actorId), 1);
  assert.equal(await transfer(owner.actorId, owner.actorId), 1);
  assert.equal(await transfer(owner.actorId, " "), 1);
  assert.equal(await transfer(owner.actorId, next.actorId), 0);
  const moved = (await peer.read("release")).tasks[0]!;
  assert.equal(moved.claim?.actorId, next.actorId);
  assert.equal(moved.checkpoint?.fromActorId, owner.actorId);
  assert.equal(moved.checkpoint?.version, 3);
  await assert.rejects(peer.fail({ ...owner, expectedVersion: 3, reason: "stale" }), conflict("task_conflict", 3, 3));
  const temp = join(store.plansRoot, ".pending.tmp");
  await writeFile(temp, "not a deliverable");
  for (const value of [path, `${path}.lock`, temp, join(".zcode", "plans", "release.json")]) {
    await assert.rejects(peer.complete({ ...next, expectedVersion: 3, evidence: [{ ...file, value }] }), PlanValidationError);
  }
  assert.equal((await store.read("release")).version, 3);
  await writeFile(join(cwd, file.value), "proof");
  const race = await Promise.allSettled([
    peer.complete({ ...next, expectedVersion: 3, evidence: [file] }),
    store.checkpoint({ ...next, expectedVersion: 3, summary: "next", nextActorId: "agent-c" }),
  ]);
  assert.equal(race.filter((item) => item.status === "fulfilled").length, 1);
  const snapshot = await store.read("release");
  assert.equal(snapshot.version, 4);
  if (snapshot.tasks[0]!.status === "claimed") {
    await peer.complete({ ...owner, actorId: "agent-c", expectedVersion: 4, evidence: [file] });
  }
  const done = await store.read("release");
  assert.equal(done.tasks[0]!.completedVersion, done.version);
  const result = await store.runWorkflow({ ...owner, taskId: "verify", expectedVersion: done.version }, async (input) => {
    const pinned = JSON.parse(input.prompt.slice(input.prompt.lastIndexOf("\n") + 1).replace(/^[^{]+/, ""));
    assert.equal(pinned.lane, "review");
    assert.deepEqual(pinned.predecessors, [{ id: "prepare", status: "completed", completedVersion: done.version,
      checkpoint: done.tasks[0]!.checkpoint, evidence: [file] }]);
    assert.ok(!input.prompt.includes("private-sibling"));
    const run = progress(input);
    run.start();
    run.report();
    run.settle("completed");
    return {};
  });
  assert.equal(result.plan.tasks[1]?.completedVersion, done.version + 2);
});

function progress(input: PlanWorkflowInput, runId = "dwfrun-1") {
  const send = (sequence: number, eventType: string, payload: Record<string, unknown>) =>
    input.onProgress({ runId, sequence, eventType, payload });
  return {
    start: () => {
      send(1, "run-started", { runId });
      send(2, "report", { item: { dispatchId: input.dispatchId, phase: "started" } });
    },
    report: () => send(3, "report", { item: { dispatchId: input.dispatchId, phase: "completed" } }),
    settle: (status: string, sequence = 4) => send(sequence, "run-settled", { status, resumable: status === "stopped" }),
  };
}

test("run passes a pinned task to /workflow, consumes only matched progress and emits exactly one JSON result", async (t) => {
  const { store, command, output, errors } = await fixture(t);
  await store.create(plan());
  assert.equal(await command(["run", "release"], {
    workflowMode: "onDemand",
    runWorkflow: async (input) => {
      assert.match(input.prompt, /^\/workflow /);
      assert.ok(input.prompt.includes(input.dispatchId));
      assert.ok(input.prompt.includes("Ship the release"));
      assert.equal(input.plan.version, 2);
      assert.equal(input.plan.tasks[0]?.dispatch?.id, input.dispatchId);
      assert.equal((await store.read("release")).version, 2);
      await assert.rejects(store.claim({ ...owner, actorId: "other", expectedVersion: 2 }), conflict("task_conflict", 2, 2));
      const run = progress(input);
      run.start();
      progress(input, "unrelated").settle("errored");
      run.report();
      run.settle("completed");
      run.settle("stopped", 5);
      return { exitCode: 0 };
    },
  }), 0);
  assert.equal(errors.length, 0);
  assert.equal(output.length, 1);
  assert.equal(JSON.parse(output[0]!).status, "completed");
  const snapshot = await store.read("release");
  assert.equal(snapshot.version, 3);
  assert.equal(snapshot.tasks[0]?.evidence[0]?.kind, "workflow");
  assert.equal(snapshot.tasks[0]?.evidence[0]?.value, "dwfrun-1");
  assert.equal(snapshot.tasks[0]?.dispatch?.sequence, 4);
  assert.deepEqual(readyTaskIds(buildPlanGraph(snapshot)), ["verify"]);
});

test("a zero-based journal certifies a dispatch only with matching, strictly increasing reports", async (t) => {
  const { store, command, output } = await fixture(t);
  await store.create(plan());
  assert.equal(await command(["run", "release"], {
    runWorkflow: async (input) => {
      const runId = "dwfrun-zero";
      const emit = (sequence: number, eventType: string, payload: Record<string, unknown>) =>
        input.onProgress({ runId, sequence, eventType, payload });
      emit(0, "run-started", { runId, caps: { maxConcurrency: 2 } });
      emit(1, "run-launched", { inputId: "input" });
      emit(2, "report", { item: { dispatchId: input.dispatchId, phase: "started" } });
      emit(3, "report", { item: { dispatchId: input.dispatchId, phase: "completed" } });
      emit(4, "run-settled", { status: "completed" });
      return { exitCode: 0 };
    },
  }), 0);
  assert.equal(JSON.parse(output[0]!).status, "completed");
  const { dispatch } = (await store.read("release")).tasks[0]!;
  assert.equal(dispatch?.reportSequence, 3);
  assert.equal(dispatch?.sequence, 4);
});

for (const mode of ["negative start", "duplicate sequence", "foreign payload"] as const) {
  test(`${mode} cannot certify completion`, async (t) => {
    const { store } = await fixture(t);
    await store.create(plan());
    const result = await store.runWorkflow({ ...owner, expectedVersion: 1 }, async ({ dispatchId, onProgress }) => {
      const runId = "run";
      onProgress({ runId, sequence: mode === "negative start" ? -1 : 0, eventType: "run-started", payload: { runId } });
      onProgress({ runId, sequence: 1, eventType: "report", payload: { item: { dispatchId, phase: "started" } } });
      onProgress({ runId, sequence: mode === "duplicate sequence" ? 1 : 2, eventType: "report",
        payload: { runId: mode === "foreign payload" ? "other" : runId, item: { dispatchId, phase: "completed" } } });
      onProgress({ runId, sequence: 3, eventType: "run-settled", payload: { status: "completed" } });
      return { exitCode: 0 };
    });
    assert.equal(result.plan.tasks[0]?.status, "unknown");
    assert.deepEqual(result.plan.tasks[0]?.evidence, []);
  });
}

test("two actors compete for one task; only the winner can unblock its side of a join", async (t) => {
  const { cwd, store } = await fixture(t);
  const other = createFilePlanStore(cwd);
  await store.create(plan({ tasks: [task("join", ["prepare", "review"]), task("review"), task("prepare")] }));
  const claims = await Promise.allSettled([store.claim({ ...owner, expectedVersion: 1 }),
    other.claim({ ...owner, actorId: "agent-b", expectedVersion: 1 })]);
  assert.equal(claims.filter((item) => item.status === "fulfilled").length, 1);
  const snapshot = await other.read("release");
  assert.equal(snapshot.version, 2);
  const winner = snapshot.tasks[2]!.claim!.actorId;
  const note: PlanEvidence = { ...file, kind: "note", verified: false };
  await store.complete({ ...owner, actorId: winner, expectedVersion: 2, evidence: [note] });
  assert.deepEqual(readyTaskIds(buildPlanGraph(await other.read("release"))), ["review"]);
  await assert.rejects(other.claim({ ...owner, taskId: "join", expectedVersion: 3 }), conflict("not_claimable", 3, 3));
  await other.claim({ ...owner, taskId: "review", expectedVersion: 3 });
  const done = await other.complete({ ...owner, taskId: "review", expectedVersion: 4, evidence: [note] });
  assert.deepEqual(readyTaskIds(buildPlanGraph(done.plan)), ["join"]);
});

test("in-flight retries cannot steal the claim, replace its checkpoint or settle a newer dispatch", async (t) => {
  const { cwd, store } = await fixture(t);
  const other = createFilePlanStore(cwd);
  await store.create(plan());
  await store.claim({ ...owner, expectedVersion: 1 });
  const update = { ...owner, expectedVersion: 2, summary: "verified prefix" };
  const saving = store.checkpoint(update);
  update.summary = "changed after admission";
  await saving;
  const request = { ...owner, expectedVersion: 3 };
  let launches = 0;
  const original = store.runWorkflow(request, async (first) => {
    launches++;
    const received = progress(first, "old");
    received.start();
    const active = { ...owner, expectedVersion: 4 };
    assert.equal((await other.claim(active)).plan.version, 4);
    await assert.rejects(other.claim({ ...owner, expectedVersion: 3 }), conflict("version_conflict", 3, 4));
    await assert.rejects(other.checkpoint({ ...active, summary: "overwrite" }), conflict("task_conflict", 4, 4));
    await assert.rejects(other.runWorkflow(active, async () => {
      launches++;
      return {};
    }), conflict("task_conflict", 4, 4));
    // 旧执行已停止，但本进程仍有尚未投递的缓冲回执。核对后重派只能使用原检查点。
    await other.recover({ ...active, confirmation: "confirmed-safe" });
    const replacement = await other.runWorkflow({ ...owner, expectedVersion: 5 }, async (next) => {
      launches++;
      assert.notEqual(next.dispatchId, first.dispatchId);
      assert.ok(next.prompt.includes("verified prefix"));
      const run = progress(next, "new");
      run.start();
      run.report();
      run.settle("completed");
      return {};
    });
    assert.equal(replacement.plan.version, 7);
    received.report();
    received.settle("completed");
    return {};
  });
  request.taskId = "verify";
  request.actorId = "other";
  await assert.rejects(original, (error: unknown) => conflict("version_conflict", 4, 7)(error) &&
    error instanceof PlanConflictError && error.details.runId === "old" && error.details.taskId === owner.taskId);
  assert.equal(launches, 2);
  const final = await store.read("release");
  assert.equal(final.tasks[0]?.checkpoint?.summary, "verified prefix");
  assert.equal(final.tasks[0]?.evidence[0]?.value, "new");
  assert.deepEqual(readyTaskIds(buildPlanGraph(final)), ["verify"]);
});

test("interruption preserves the last handed-off checkpoint through reopen, stale CAS and explicit recovery", async (t) => {
  const { store, cwd } = await fixture(t);
  await store.create(plan({ tasks: [{ ...task("prepare"), lane: "build" }, { ...task("same"), lane: "build" }] }));
  await store.claim({ ...owner, expectedVersion: 1 });
  const next = { ...owner, actorId: "agent-b" };
  const transfer = { ...owner, expectedVersion: 2, summary: "saved prefix", nextActorId: next.actorId };
  const moving = store.checkpoint(transfer);
  transfer.nextActorId = "mutated";
  const checkpoint = (await moving).plan.tasks[0]!.checkpoint;
  const interrupted = await store.runWorkflow({ ...next, expectedVersion: 3 }, async (input) => {
    progress(input, "original").start();
    throw new Error("lost progress stream");
  });
  assert.equal(interrupted.plan.tasks[0]?.status, "unknown");
  assert.equal(interrupted.plan.tasks[0]?.dispatch?.runId, "original");
  const other = createFilePlanStore(cwd);
  const saved = await other.read("release");
  assert.equal(saved.version, 5);
  assert.deepEqual(readyTaskIds(buildPlanGraph(saved)), []);
  assert.deepEqual(saved.tasks[0]?.checkpoint, checkpoint);
  await assert.rejects(other.recover({ ...next, expectedVersion: 4, confirmation: "confirmed-safe" }), conflict("version_conflict", 4, 5));
  await assert.rejects(other.recover({ ...owner, expectedVersion: 5, confirmation: "confirmed-safe" }), conflict("task_conflict", 5, 5));
  const recovered = await other.recover({ ...next, expectedVersion: 5, confirmation: "confirmed-safe" });
  assert.deepEqual(recovered.plan.tasks[0]?.checkpoint, checkpoint);
  assert.equal(recovered.plan.tasks[0]?.dispatch, undefined);
  assert.equal(recovered.plan.tasks[0]?.claim?.actorId, next.actorId);
  await assert.rejects(store.checkpoint({ ...transfer, expectedVersion: 3 }), conflict("version_conflict", 3, 6));
  const resumed = await store.checkpoint({ ...next, expectedVersion: 6, summary: "new prefix" });
  assert.equal(resumed.plan.tasks[0]?.checkpoint?.fromActorId, undefined);
});

test("a dispatch needs version space for its receipt before the runner receives control", async (t) => {
  const { store } = await fixture(t);
  const { path } = await store.create(plan());
  const version = Number.MAX_SAFE_INTEGER - 1;
  const before = JSON.stringify(plan({ version }));
  await writeFile(path, before);
  let calls = 0;
  await assert.rejects(store.runWorkflow({ ...owner, expectedVersion: version }, async () => {
    calls++;
    return {};
  }), PlanValidationError);
  assert.equal(calls, 0);
  assert.equal(await readFile(path, "utf8"), before);
});

test("CLI plan run relays real session progress without mixing prompt output into JSON", async (t) => {
  const { cwd, store, output, errors } = await fixture(t);
  await store.create(plan());
  const capture = (lines: string[]) => ({ isTTY: false, write: (line: string) => !!lines.push(line) }) as NodeJS.WriteStream;
  const code = await run({
    argv: ["plan", "run", "release", "--json", "--workflow-mode", "onDemand"],
    stdin: { isTTY: false } as NodeJS.ReadStream, stdout: capture(output), stderr: capture(errors),
  }, {
    cwd: () => cwd, env: {}, skipUserConfig: true,
    loadDotenv: () => ({ keys: [], loaded: false }),
    startProcessProviderRegistryRuntime: async () => ({ dispose: () => {}, runtime: { registryService: {} } }) as never,
    createZCodeApp: () => ({
      sessionId: "session-plan", traceId: "trace-plan", runtime: {},
      submitPrompt: async (prompt: string, options: { onEvent: (event: SessionEvent) => void }) => {
        const dispatchId = (await store.read("release")).tasks[0]!.dispatch!.id;
        assert.match(prompt, /^\/workflow /);
        assert.ok(prompt.includes(dispatchId));
        const runId = "dwfrun-live";
        const emit = (sequence: number, eventType: string, payload: Record<string, unknown>) =>
          options.onEvent({ type: SessionEventType.DynamicWorkflowRunProgress,
            payload: { runId, sequence, eventType, payload } } as unknown as SessionEvent);
        emit(1, "run-started", { runId });
        emit(2, "report", { item: { dispatchId, phase: "started" } });
        emit(3, "report", { item: { dispatchId, phase: "completed" } });
        emit(4, "run-settled", { status: "completed" });
        return { events: [], projection: {}, response: "never print the model reply as a second result" };
      },
    }) as never,
  });
  assert.equal(code, 0, errors.join(""));
  assert.equal(JSON.parse(output.join("")).runId, "dwfrun-live");
  assert.equal((await store.read("release")).tasks[0]?.status, "completed");
});

test("disabled/missing runner, external path, blocked task and stale request never start work", async (t) => {
  const { store, command } = await fixture(t);
  const { path } = await store.create(plan());
  let calls = 0;
  const deps = { runWorkflow: async () => { calls++; return { exitCode: 0 }; } };
  assert.equal(await command(["run", "release"]), 1);
  assert.equal(await command(["run", "release"], { ...deps, workflowMode: "disabled" }), 1);
  assert.equal(await command(["run", path], deps), 1);
  assert.equal(await command(["run", "release", "verify", "a", "1"], deps), 1);
  assert.equal(await command(["run", "release", "prepare", "a", "2"], deps), 1);
  assert.equal(calls, 0);
  assert.equal((await store.read("release")).version, 1);
});

test("stopped workflow remains failed after a late completion; recovery never reruns the task", async (t) => {
  const { store, command, output } = await fixture(t);
  await store.create(plan());
  await store.claim({ ...owner, expectedVersion: 1 });
  await store.checkpoint({ ...owner, expectedVersion: 2, summary: "persisted progress" });
  const result = await command(["run", "release", "prepare", owner.actorId, "3"], {
    runWorkflow: async (input) => {
      assert.ok(input.prompt.includes("persisted progress"));
      const run = progress(input);
      run.start();
      run.settle("stopped");
      run.settle("completed", 5);
      return { exitCode: 7 };
    },
  }, false);
  assert.equal(result, 7);
  assert.equal(output.length, 1);
  assert.match(output[0]!, /failed.*dwfrun-1/);
  const failed = (await store.read("release")).tasks[0]!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.dispatch?.resumable, true);
  assert.deepEqual(failed.evidence, []);
  assert.equal(await command(["recover", "release", "prepare", owner.actorId, "5", "confirmed-safe"]), 0);
  assert.equal((await store.read("release")).tasks[0]?.checkpoint?.summary, "persisted progress");
});

for (const mode of ["throw", "reply only", "missing report", "out of order", "foreign report", "synthetic"] as const) {
  test(`workflow ${mode} is not completion evidence or authority to retry`, async (t) => {
    const { store, command, output } = await fixture(t);
    await store.create(plan());
    let calls = 0;
    const runWorkflow = async (input: PlanWorkflowInput) => {
      calls++;
      if (mode === "throw") throw new Error("interrupted");
      if (mode === "reply only") return { exitCode: 0, runId: "unverified", response: "done" };
      const run = progress(input);
      run.start();
      if (mode === "foreign report") progress(input, "different").report();
      if (mode === "out of order" || mode === "synthetic") run.report();
      if (mode === "synthetic") {
        input.onProgress({ runId: "dwfrun-1", eventType: "run-settled", sequence: 4,
          syntheticSettlement: true, payload: { status: "completed" } });
      } else run.settle("completed", mode === "out of order" ? 2 : 4);
      return { exitCode: 0 };
    };
    assert.equal(await command(["run", "release"], { runWorkflow }), 1);
    assert.equal(JSON.parse(output[0]!).status, "unknown");
    assert.equal(await command(["run", "release", "prepare", "workflow", "3"], { runWorkflow }), 1);
    assert.equal(calls, 1);
    assert.equal((await store.read("release")).tasks[0]?.status, "unknown");
  });
}

test("dispatch commits before synchronous submission; waiting releases the lock and errors cannot erase a receipt", async (t) => {
  const { store, cwd, command, output } = await fixture(t);
  const { path } = await store.create(plan());
  const peer = createFilePlanStore(cwd);
  let lockedAtEntry = false;
  let dispatchId = "";
  const code = await command(["run", "release"], { runWorkflow: async (input) => {
    // 这里只观测同步交接瞬间；异步探测会跨过解锁边界，无法证明两者之间没有空窗。
    lockedAtEntry = existsSync(`${path}.lock`);
    dispatchId = input.dispatchId;
    input.plan.tasks[0]!.title = "untrusted runner view";
    const committed = await peer.read("release");
    assert.equal(committed.tasks[0]?.dispatch?.id, dispatchId);
    assert.equal(committed.tasks[0]?.title, "prepare");
    assert.equal(existsSync(`${path}.lock`), false);
    assert.equal(committed.version, 2);
    await assert.rejects(peer.checkpoint({ ...owner, actorId: "workflow", expectedVersion: 2,
      nextActorId: "other", summary: "steal" }), conflict("task_conflict", 2, 2));
    const run = progress(input);
    run.start();
    run.report();
    run.settle("completed");
    throw new Error("shutdown after journal commit");
  } });
  assert.equal(code, 1);
  assert.equal(lockedAtEntry, true);
  assert.equal(JSON.parse(output[0]!).status, "completed");
  assert.equal((await peer.read("release")).tasks[0]?.evidence[0]?.id, dispatchId);
});

for (const mode of ["changed", "damaged", "busy"] as const) {
  test(`settlement ${mode} preserves the runner exit, correlation and original dispatch without replay`, async (t) => {
    const { store, command, output } = await fixture(t);
    const { path } = await store.create(plan());
    let dispatchId = "";
    let calls = 0;
    let before = "";
    const code = await command(["run", "release"], { runWorkflow: async (input) => {
      calls++;
      dispatchId = input.dispatchId;
      const run = progress(input);
      run.start();
      run.report();
      run.settle("completed");
      const snapshot = await store.read("release");
      if (mode === "busy") await writeFile(`${path}.lock`, "other", { flag: "wx" });
      else await writeFile(path, mode === "damaged" ? "{" : JSON.stringify({ ...snapshot, objective: "same-version replacement" }));
      before = await readFile(path, "utf8");
      return { exitCode: 7 };
    } });
    assert.equal(code, 7);
    assert.equal(calls, 1);
    assert.equal(output.length, 1);
    const response = JSON.parse(output[0]!);
    assert.equal(response.reason, mode === "busy" ? "lock_unavailable" : mode === "damaged" ? "settlement_unconfirmed" : "task_conflict");
    assert.equal(response.dispatchId, dispatchId);
    assert.equal(response.runId, "dwfrun-1");
    assert.equal(response.expectedVersion, 2);
    assert.equal(await readFile(path, "utf8"), before);
  });
}

for (const mode of ["restarted", "reused", "foreign item", "changed call", "superseded", "two runs", "late",
  "errored success", "resumable success", "stopped success", "second binding"] as const) {
  test(`a ${mode} workflow report cannot unlock dependents`, async (t) => {
    const { store } = await fixture(t);
    await store.create(plan());
    let delayed: (() => void) | undefined;
    const result = await store.runWorkflow({ ...owner, expectedVersion: 1 }, async (input) => {
      const { onProgress, dispatchId } = input;
      const runId = "first";
      const emit = (sequence: number, eventType: string, payload: Record<string, unknown>, toolCallId = "call") =>
        onProgress({ runId, sequence, eventType, payload, toolCallId });
      emit(0, "run-started", { runId });
      if (mode === "reused") emit(1, "run-settled", { status: "stopped" });
      if (mode === "restarted" || mode === "reused") emit(2, "run-started", { runId });
      emit(3, "report", { item: { phase: "started", dispatchId } });
      if (mode === "two runs") progress(input, "other").start();
      const finish = () => {
        emit(4, "report", { item: { phase: "completed", dispatchId, runId: mode === "foreign item" ? "other" : runId } },
          mode === "changed call" ? "other-call" : "call");
        emit(5, "run-settled", { status: "completed",
          ...(mode === "superseded" ? { supersededBy: "other" } : {}),
          ...(mode === "errored success" ? { error: { message: "failed" } } : {}),
          ...(mode === "resumable success" ? { resumable: true } : {}),
          ...(mode === "stopped success" ? { stopReason: "user" } : {}) });
        if (mode === "second binding") progress(input, "other").start();
      };
      if (mode === "late") delayed = finish;
      else finish();
      return {};
    });
    delayed?.();
    assert.equal(result.exitCode, 1);
    const snapshot = await store.read("release");
    assert.equal(snapshot.tasks[0]?.status, "unknown");
    assert.deepEqual(readyTaskIds(buildPlanGraph(snapshot)), []);
    assert.deepEqual(snapshot.tasks[0]?.evidence, []);
  });
}

test("a competing amendment invalidates a late workflow receipt instead of silently merging it", async (t) => {
  const { store, command, output } = await fixture(t);
  await store.create(plan());
  assert.equal(await command(["run", "release"], { runWorkflow: async (input) => {
    await store.amend({ ...owner, expectedVersion: 2, patch: { title: "changed", reason: "concurrent" } });
    const run = progress(input);
    run.start();
    run.report();
    run.settle("completed");
    return { exitCode: 0 };
  } }), 1);
  const response = JSON.parse(output[0]!);
  assert.equal(response.reason, "version_conflict");
  assert.equal(response.runId, "dwfrun-1");
  const snapshot = await store.read("release");
  assert.equal(response.dispatchId, snapshot.tasks[0]?.dispatch?.id);
  assert.equal(snapshot.title, "changed");
  assert.equal(snapshot.tasks[0]?.status, "claimed");
  assert.deepEqual(snapshot.tasks[0]?.evidence, []);
  assert.equal(await command(["recover", "release", "prepare", "workflow", "3", "confirmed-safe"]), 0);
});
