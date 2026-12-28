// C9-4 / Source Authority §4 定向回归：单 lane 串行、换代只认当前登记、首连与尾随交错。
import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderProvisioningEnvironmentCoordinator } from "../src/main/providerProvisioningEnvironmentCoordinator.js";

const key = "env:ssh:source-1";

function deferred() {
  return Promise.withResolvers<void>();
}

test("C9-4: 同号替换后旧回调只记自己的结果，首连由接任者结算且并发为一", async () => {
  const coordinator = new ProviderProvisioningEnvironmentCoordinator({ now: () => 10 });
  const aGate = deferred();
  const bGate = deferred();
  let active = 0;
  let maxActive = 0;
  const triggers: string[] = [];
  const run = async (gate: Promise<void>, trigger: string) => {
    active++;
    maxActive = Math.max(maxActive, active);
    triggers.push(trigger);
    try {
      await gate;
    } finally {
      active--;
    }
  };
  const a = coordinator.register(key, "session", () => run(aGate.promise, "a"), "source-1");
  const b = coordinator.register(key, "session", () => run(bGate.promise, "b"), "source-1");
  await Promise.resolve();
  // A 的 dispose 不能摘掉同号后继登记。
  a.dispose();
  const both = Promise.all([a.initialSync, b.initialSync]);
  aGate.resolve(); // A 的成功在 B 登记后迟到，不能结清首连。
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(maxActive, 1);
  assert.deepEqual(triggers, ["a", "b"]);
  bGate.resolve();
  await both;
  assert.equal(maxActive, 1);
  assert.deepEqual(triggers, ["a", "b"]);
  const status = await coordinator.getLaneStatus("source-1");
  assert.equal(status.lane, "present");
  if (status.lane === "present") {
    assert.equal(status.running, false);
    assert.equal(status.lastResult?.outcome, "success");
  }
});

test("C9-4: 旧登记失败不影响接任者，接任者首连失败同时拒绝共享的 initialSync", async () => {
  const coordinator = new ProviderProvisioningEnvironmentCoordinator({ now: () => 5 });
  const aGate = deferred();
  const a = coordinator.register(key, "session", async () => {
    await aGate.promise;
  }, "source-1");
  const bGate = deferred();
  const b = coordinator.register(key, "session", async () => {
    await bGate.promise;
    throw new Error("first connect failed");
  }, "source-1");
  const aRejected = assert.rejects(a.initialSync, /first connect failed/u);
  const bRejected = assert.rejects(b.initialSync, /first connect failed/u);
  aGate.reject(new Error("late stale"));
  await Promise.resolve();
  bGate.reject(new Error("first connect failed"));
  await Promise.all([aRejected, bRejected]);
  const status = await coordinator.getLaneStatus("source-1");
  assert.equal(status.lane, "present");
  if (status.lane === "present") assert.equal(status.lastResult?.outcome, "failed");
});

test("C9-4: 首连未结算时 requestAll 不抢尾随，首连成功后再执行最新触发且失败只记录", async () => {
  const coordinator = new ProviderProvisioningEnvironmentCoordinator({ now: () => 7 });
  const first = deferred();
  const trailing = deferred();
  const triggers: string[] = [];
  let calls = 0;
  const registration = coordinator.register(key, "session", async (trigger) => {
    calls++;
    triggers.push(trigger);
    if (calls === 1) {
      await first.promise;
      return;
    }
    await trailing.promise;
    throw new Error("background sync failed");
  }, "source-1");
  const notified = coordinator.requestAll("source-change");
  first.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(triggers, ["environment-online", "source-change"]);
  trailing.resolve();
  await Promise.all([notified, registration.initialSync]);
  const status = await coordinator.getLaneStatus("source-1");
  assert.equal(status.lane, "present");
  if (status.lane === "present") assert.equal(status.lastResult?.outcome, "failed");
});

test("C9-4: execute 同步重入登记替换与变更时，drain 只选当前登记并保持单并发", async () => {
  const coordinator = new ProviderProvisioningEnvironmentCoordinator({ now: () => 9 });
  const triggers: string[] = [];
  let registered: ReturnType<typeof coordinator.register> | undefined;
  let maxActive = 0;
  let active = 0;
  const enter = (trigger: string) => {
    active++;
    maxActive = Math.max(maxActive, active);
    triggers.push(trigger);
  };
  const registration = coordinator.register(key, "session", async (trigger) => {
    enter(trigger);
    try {
      if (!registered) {
        registered = coordinator.register(key, "session", async (next) => {
          enter(next);
          active--;
        }, "source-1");
        void coordinator.requestAll("source-change");
      }
      await Promise.resolve();
    } finally {
      active--;
    }
  }, "source-1");
  await Promise.all([registration.initialSync, registered!.initialSync]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(maxActive, 1);
  assert.deepEqual(triggers, ["environment-online", "environment-online", "source-change"]);
});

test("C9-4: 首连失败后显式 retry 独立执行所请求代际，不把原失败改为成功", async () => {
  const coordinator = new ProviderProvisioningEnvironmentCoordinator({ now: () => 3 });
  const triggers: string[] = [];
  const registration = coordinator.register(key, "session", async (trigger) => {
    triggers.push(trigger);
    if (trigger === "environment-online") throw new Error("offline");
  }, "source-1");
  await assert.rejects(registration.initialSync, /offline/u);
  const status = await coordinator.retry("source-1");
  assert.equal(triggers.at(-1), "user-retry");
  assert.equal(status.lane, "present");
  if (status.lane === "present") assert.equal(status.lastResult?.outcome, "success");
});

test("C9-4: 普通同步中撤掉最后登记再登记新会话时，先执行重新上线代", async () => {
  const coordinator = new ProviderProvisioningEnvironmentCoordinator({ now: () => 4 });
  const triggers: string[] = [];
  const ordinaryGate = deferred();
  const first = coordinator.register(key, "first", async (trigger) => {
    triggers.push(`${"first"}:${trigger}`);
    if (trigger === "source-change") await ordinaryGate.promise;
  }, "source-1");
  await first.initialSync;
  const changing = coordinator.requestAll("source-change");
  await Promise.resolve();
  first.dispose();
  const second = coordinator.register(key, "second", async (trigger) => {
    triggers.push(`second:${trigger}`);
  }, "source-1");
  void coordinator.requestAll("source-change");
  ordinaryGate.resolve();
  await Promise.all([changing, second.initialSync]);
  assert.deepEqual(triggers, [
    "first:environment-online",
    "first:source-change",
    "second:environment-online",
    "second:source-change",
  ]);
});

test("C9-4: drain 完成与下一次请求在同一轮微任务交错时不丢失新代", async () => {
  const coordinator = new ProviderProvisioningEnvironmentCoordinator({ now: () => 2 });
  const triggers: string[] = [];
  let fired = false;
  const registration = coordinator.register(key, "session", async (trigger) => {
    triggers.push(trigger);
    if (trigger === "environment-online" && !fired) {
      fired = true;
      // 完成回调微任务中触发新的通知，不能因复用已结束的 drain 而丢失。
      queueMicrotask(() => { void coordinator.requestAll("source-change"); });
    }
  }, "source-1");
  await registration.initialSync;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(triggers, ["environment-online", "source-change"]);
});
