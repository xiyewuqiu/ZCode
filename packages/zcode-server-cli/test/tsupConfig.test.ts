import { type ChildProcess, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { CoreUpdateGate } from "../src/server-core/updateIdle.js";
import { stopForUpdate } from "../src/supervisor/updateIdle.js";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Supervisor } from "../src/supervisor/supervisor.js";
import { controlRequestSchema } from "../src/contracts.js";
import * as controlClient from "../src/ipc/controlClient.js";
import { DataRootLock } from "../src/runtime/lock.js";
import { resolveServerLayout } from "../src/runtime/paths.js";
import { ReleaseManager } from "../src/runtime/releaseManager.js";
import * as statusSnapshot from "../src/runtime/statusSnapshot.js";
import { createUpdateDaemonHandoff } from "../src/runtime/updateHandoff.js";
import { collectBareModuleSpecifiers } from "../src/packaging/stageDependencies.js";
import { SERVER_CLI_DEFINES } from "../tsup.config.js";
import { loadBuiltinProviderConfig } from "../../../scripts/builtin-provider-config.mjs";

describe("server cli tsup config", () => {
  it("embeds the selected environment's Built-in config used by Server Core", async () => {
    const expected = await loadBuiltinProviderConfig();
    expect(JSON.parse(SERVER_CLI_DEFINES.__ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__)).toBe(
      expected.content,
    );
  });

  it("embeds the product version and the Source Server compatibility floor", () => {
    const rootPackageJson = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../../package.json"), "utf8"),
    ) as { version: string; zcodeCompatibility?: { minCompatibleVersion?: string } };

    expect(JSON.parse(SERVER_CLI_DEFINES.__ZCODE_VERSION__)).toBe(rootPackageJson.version);
    // 缺少这个 define 时 shared 的 ZCODE_MIN_COMPATIBLE_VERSION 会回退为产品版本，
    // Desktop 与远端 Server 的兼容性判定就失去了独立的下限。
    expect(JSON.parse(SERVER_CLI_DEFINES.__ZCODE_MIN_COMPATIBLE_VERSION__)).toBe(
      rootPackageJson.zcodeCompatibility?.minCompatibleVersion ?? rootPackageJson.version,
    );
  });
});

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const tsupCli = join(dirname(require.resolve("tsup/package.json")), "dist/cli-default.js");

vi.mock("@zcode/services/node", () => ({
  createServiceLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// 只替换进程与落盘边界。生产的 launchCore、IPC 解析、条件停止和终态监听必须一起走。
function supervisedCore() {
  const commands: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 71, connected: true, exitCode: null, signalCode: null, killed: false,
    kill: vi.fn(),
    send(frame: { command: string; generation: number; requestId: string }) {
      commands.push(frame.command);
      if (frame.command === "probe-update-idle") {
        child.emit("message", {
          type: "update-idle-result", generation: frame.generation, requestId: frame.requestId, idle: true,
        });
      } else if (frame.command === "shutdown-if-idle") {
        requested.resolve({ type: "shutdown-ack", generation: frame.generation, requestId: frame.requestId });
      }
      return true;
    },
  });
  const requested = Promise.withResolvers<{ type: string; generation: number; requestId: string }>();
  const core = child as unknown as ChildProcess;
  const supervisor = new Supervisor({ launcher: { launch: () => core }, version: "1.0.0" });
  Object.defineProperty(supervisor, "persistStatusSnapshot", { value: async () => {} });
  supervisor["state"] = "starting";
  supervisor["launchCore"]();
  child.emit("message", { type: "ready", generation: 1, host: "127.0.0.1", port: 71, version: "1.0.0" });
  return {
    child, commands, supervisor, requested: requested.promise,
    stop: (force = false) => supervisor["stopForMaintenance"]("update", core, 1, force),
  };
}

// 同一发行包中的 Supervisor 和 Core 独立换代；覆盖实际 IPC 门禁，不以 bundle 中出现字符串代替行为。
describe("Source Server update across Core generations", () => {
  it("requires both this child's correlated ACK and a normal process terminal event", async () => {
    const { child, stop, requested, supervisor, commands } = supervisedCore();
    const stopped = stop();
    const ack = await requested;
    child.emit("message", ack);
    child.emit("message", { type: "exit", reason: "idle" });
    child.emit("disconnect");
    await Promise.resolve();
    expect(supervisor.status()).toMatchObject({ state: "stopping", pid: child.pid });
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await expect(stopped).resolves.toBe(true);
    expect(supervisor.status().pid).toBeNull();
    expect(commands).toEqual(["probe-update-idle", "shutdown-if-idle"]);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(["stale", "disconnect", "error", "fatal", "signal", "nonzero", "late", "activity"])(
    "%s cannot authorize maintenance or fall back to ordinary shutdown", async (mode) => {
      const { child, stop, requested, supervisor, commands } = supervisedCore();
      const stopped = stop();
      const ack = await requested;
      if (mode === "activity") {
        child.emit("message", { type: "task-activity", runningTaskCount: 1 });
        child.emit("message", { type: "task-activity", runningTaskCount: 0 });
      }
      child.emit("message", { type: "shutdown-ack" });
      child.emit("message", { ...ack, generation: 0 });
      child.emit("message", { ...ack, requestId: "earlier" });
      if (mode === "disconnect") child.emit("disconnect");
      if (mode === "error") child.emit("error", new Error("IPC failed"));
      if (mode === "fatal") child.emit("message", { type: "fatal", message: "cleanup failed" });
      if (mode === "late") child.emit("exit", 0, null);
      if (mode !== "stale") child.emit("message", ack);
      child.emit("close", mode === "nonzero" ? 1 : 0, mode === "signal" ? "SIGTERM" : null);
      await expect(stopped).rejects.toThrow();
      expect(supervisor.status()).toMatchObject({ state: "stop-failed", pid: null });
      expect(commands).not.toContain("shutdown");
      expect(child.kill).not.toHaveBeenCalled();
    },
  );

  it("does not credit a replacement with the same pid for the old child's exit", async () => {
    const { child, stop, requested, supervisor } = supervisedCore();
    const stopped = stop();
    child.emit("message", await requested);
    const replacement = Object.assign(new EventEmitter(), { pid: child.pid }) as unknown as ChildProcess;
    supervisor["core"] = replacement;
    child.emit("exit", 0, null);
    await expect(stopped).rejects.toThrow("changed");
    expect(supervisor["core"]).toBe(replacement);
    supervisor["clearCoreScopedStatus"]();
  });

  it("does not turn an ACK without exit into success or a kill at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const { child, stop, requested, supervisor } = supervisedCore();
      const stopped = stop();
      const ack = await requested;
      child.emit("message", ack);
      const failure = expect(stopped).rejects.toThrow("not confirmed");
      await vi.advanceTimersByTimeAsync(20_000);
      await failure;
      expect(supervisor.status()).toMatchObject({ state: "stop-failed", pid: child.pid });
      child.emit("message", ack);
      child.emit("exit", 0, null);
      expect(supervisor.status()).toMatchObject({ state: "stop-failed", pid: null });
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("explicit force still waits for the exact old Core, even without a tagged ACK", async () => {
    const { child, commands, stop, supervisor } = supervisedCore();
    child.emit("message", { type: "task-activity", runningTaskCount: 1 });
    const stopped = stop(true);
    expect(commands).toEqual(["shutdown"]);
    child.emit("message", { type: "shutdown-ack" });
    expect(supervisor.status().pid).toBe(child.pid);
    child.emit("exit", 0, null);
    await expect(stopped).resolves.toBe(true);
  });

  it("rejects an intervening service call and waits for actual connection cleanup", async () => {
    let revision = 1;
    const gate = new CoreUpdateGate(async () => true, () => false, () => revision);
    const shutdown = vi.fn();
    const send = vi.fn(async (_frame: unknown) => {});
    const request = { requestId: "first", generation: 1 };
    await gate.handle({ ...request, command: "probe-update-idle", conditional: true }, 1, send, shutdown);
    revision++;
    await gate.handle({ ...request, command: "shutdown-if-idle" }, 1, send, shutdown);
    expect(send).toHaveBeenLastCalledWith({ ...request, type: "update-idle-result", idle: false });
    expect(shutdown).not.toHaveBeenCalled();
    const cleanup = Promise.withResolvers<void>();
    gate.detach(() => cleanup.promise);
    expect(await gate.acquire("busy")).toBe(false);
    const drained = vi.fn();
    const pending = gate.drain().then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    cleanup.resolve();
    await pending;
    expect(drained).toHaveBeenCalledOnce();
    await expect(gate.run(async () => 0)).rejects.toThrow("draining");
  });
  it("invalidates a held proof at the deadline before timer dispatch, never by a fresh request", async () => {
    const gate = new CoreUpdateGate(async () => true, () => false);
    const send = vi.fn(async (_frame: unknown) => {});
    const shutdown = vi.fn();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      expect(await gate.acquire("expired")).toBe(true);
      now.mockReturnValue(60_000);
      await gate.handle({ command: "shutdown-if-idle", generation: 1, requestId: "expired" }, 1, send, shutdown);
      expect(shutdown).not.toHaveBeenCalled();
      expect(await gate.acquire("new")).toBe(true);
      await gate.handle({ command: "shutdown-if-idle", generation: 1, requestId: "new" }, 1, send, shutdown);
      expect(shutdown).toHaveBeenCalledExactlyOnceWith("new");
    } finally {
      now.mockRestore();
    }
  });

  it("restores ready only for an explicit refusal and does not kill a busy rollback candidate", async () => {
    const { child, commands, requested, supervisor, stop } = supervisedCore();
    const stopped = stop();
    const { generation, requestId } = await requested;
    child.emit("message", { type: "update-idle-result", generation, requestId, idle: false });
    await expect(stopped).resolves.toBe(false);
    child.emit("message", { type: "task-activity", runningTaskCount: 1 });
    await expect(supervisor["stopRollbackCore"](false)).rejects.toThrow();
    expect(commands).not.toContain("shutdown");
    expect(child.kill).not.toHaveBeenCalled();
    supervisor["clearCoreScopedStatus"]();
  });

  it("holds both RPC surfaces until cancellation and ignores late probes", async () => {
    let finish!: (idle: boolean) => void;
    const gate = new CoreUpdateGate(
      () => new Promise<boolean>((resolve) => { finish = resolve; }),
      () => false,
    );
    const first = gate.acquire("first");
    await expect(gate.run(async () => 1)).rejects.toThrow("updating");
    gate.cancel("first");
    const resolveFirst = finish;
    const next = gate.acquire("next");
    resolveFirst(true);
    expect(await first).toBe(false);
    finish(true);
    expect(await next).toBe(true);
    gate.cancel("first");
    await expect(gate.run(async () => 1)).rejects.toThrow("updating");
    gate.cancel("next");
    await expect(gate.run(async () => 1)).resolves.toBe(1);
  });

  it("rejects ongoing RPCs, Worker failures and activity during the probe", async () => {
    const gate = new CoreUpdateGate(async () => true, () => false);
    await gate.run(async () => expect(await gate.acquire("busy")).toBe(false));
    const pending = gate.acquire("changed");
    gate.activityChanged();
    expect(await pending).toBe(false);
    const unavailable = new CoreUpdateGate(async () => { throw new Error("offline"); }, () => false);
    expect(await unavailable.acquire("offline")).toBe(false);
    await expect(unavailable.run(async () => 1)).resolves.toBe(1);
  });

  it.each([
    ["busy", false], ["unavailable", false], ["stale", false], ["replaced", false],
    ["idle", true], ["force", true],
  ] as const)("%s: only a current proof or explicit force may stop Core", async (mode, allowed) => {
    let stopped = 0;
    let current = true;
    const commands: string[] = [];
    const core = Object.assign(new EventEmitter(), {
      connected: true,
      send(message: { command: string; generation: number; requestId: string }) {
        commands.push(message.command);
        if (message.command !== "probe-update-idle" || mode === "unavailable") return true;
        if (mode === "replaced") current = false;
        core.emit("message", {
          type: "update-idle-result", requestId: message.requestId,
          generation: mode === "stale" ? 6 : message.generation, idle: mode !== "busy",
        });
        return true;
      },
    });
    expect(await stopForUpdate({
      core: core as unknown as ChildProcess, generation: 7, force: mode === "force",
      canStop: () => current, timeoutMs: 10, stop: async () => { stopped++; return true; },
    })).toBe(allowed);
    expect(stopped).toBe(allowed ? 1 : 0);
    expect(core.listenerCount("message")).toBe(0);
    if (!allowed) expect(commands).toContain("cancel-update-idle");
    if (mode === "force") expect(commands).toEqual([]);
  });
});

describe("Source Server daemon update handoff", () => {
  it.each([
    "busy", "unsupported", "timeout", "ordinary-ack", "changed", "wrong-snapshot",
    "success", "rollback-busy", "rollback-timeout", "rollback",
  ])("%s: only a confirmed owner may yield to another release", async (mode) => {
    const layout = resolveServerLayout(join(tmpdir(), "handoff-fixture"));
    const previous = { version: "1.0.0", releaseDir: "old" };
    const target = { version: "2.0.0", releaseDir: "new", releaseId: "candidate" };
    const events: string[] = [];
    const requests: string[] = [];
    let locked = true;
    let rollback = false;
    function candidate() {
      const current = supervisedCore();
      current.supervisor["activeRelease"] = target;
      if (mode === "busy" || (rollback && mode === "rollback-busy")) {
        current.child.emit("message", { type: "task-activity", runningTaskCount: 1 });
      }
      void current.requested.then((ack) => {
        current.child.emit("message", ack);
        current.child.emit("exit", 0, null);
      });
      return current;
    }
    let owner = candidate();
    try {
      // 只替换 control 传输、进程启动和磁盘；走真实请求解析、生命周期门和两次停机等待。
      vi.spyOn(DataRootLock.prototype, "inspect").mockImplementation(async () =>
        locked ? { state: "active", pid: process.pid } : { state: "missing" },
      );
      vi.spyOn(DataRootLock.prototype, "release").mockImplementation(async () => {
        events.push("released");
        locked = false;
      });
      vi.spyOn(statusSnapshot, "readPersistedStatusDetailed").mockImplementation(async () => {
        const status = owner.supervisor.status();
        status.updatedAt = status.state === "stopped" ? 2 : 1;
        if (mode === "wrong-snapshot" && !locked) status.generation++;
        return { state: "valid", status };
      });
      vi.spyOn(controlClient, "requestControl").mockImplementation(async (_, request) => {
        requests.push(request.command);
        if (request.command === "stop-for-update") {
          if (mode === "unsupported" || mode === "timeout" || (rollback && mode === "rollback-timeout")) {
            throw new Error(mode);
          }
          if (mode === "ordinary-ack") return { stopping: true };
          if (mode === "changed") owner.supervisor["generation"]++;
        }
        return owner.supervisor["handleControl"](controlRequestSchema.parse({ id: "handoff", ...request }));
      });
      vi.spyOn(ReleaseManager.prototype, "restoreCurrent").mockImplementation(async () => {
        events.push("restore");
      });
      const handoff = createUpdateDaemonHandoff({
        async startDaemon(_, release) {
          events.push(release.releaseDir);
          if (release === target) {
            rollback = true;
            locked = true;
            owner = candidate();
          }
        },
        async readRuntimeIdentity() {
          if (mode.startsWith("rollback")) throw new Error("identity mismatch");
          return {
            supervisorVersion: target.version, activeReleaseVersion: target.version, coreVersion: target.version,
            supervisorReleaseId: target.releaseId, activeReleaseId: target.releaseId, coreReleaseId: target.releaseId,
          };
        },
      });
      const result = handoff.converge({ layout, previous, target });
      if (mode === "success") await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toThrow();
      expect(requests).not.toContain("stop");
      expect(requests.filter((command) => command === "stop-for-update")).toHaveLength(
        mode.startsWith("rollback") ? 2 : 1,
      );
      expect(owner.commands).not.toContain("shutdown");
      expect(owner.child.kill).not.toHaveBeenCalled();
      if (mode === "rollback") expect(events).toEqual(["released", "new", "released", "restore", "old"]);
      else if (mode === "success" || mode.startsWith("rollback")) expect(events).toEqual(["released", "new"]);
      else expect(events).toEqual(mode === "wrong-snapshot" ? ["released"] : []);
    } finally {
      owner.supervisor["clearCoreScopedStatus"]();
      vi.restoreAllMocks();
    }
  });
});

describe("real ESM Server bundle", () => {
  let runtimeDir = "";

  beforeAll(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), "zcode-server-bundle-"));
    await execFileAsync(process.execPath, [tsupCli, "--out-dir", runtimeDir, "--silent"], {
      cwd: packageRoot,
      timeout: 25_000,
    });
    await writeFile(join(runtimeDir, "package.json"), '{"type":"module"}\n', "utf8");
    await symlink(
      resolve(packageRoot, "../../node_modules"),
      join(runtimeDir, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
  }, 45_000);

  afterAll(async () => {
    if (runtimeDir) await rm(runtimeDir, { recursive: true, force: true });
  });

  it("loads the real ESM Server CLI bundle before handling a version probe", async () => {
    // Bug 原因：源码测试不会经过真实 ESM 打包，模拟发行包也不会加载真实 services。
    // 必须执行实际 ESM 产物，才能捕获间接依赖 yazl 内的 require("fs") 启动崩溃。
    const { stdout } = await execFileAsync(
      process.execPath,
      [join(runtimeDir, "server-cli.js"), "--version", "--json"],
      {
        cwd: runtimeDir,
        // 不继承测试加载器；发行入口需要依靠 Node 自身的模块加载规则启动。
        env: { ...process.env, NODE_OPTIONS: "" },
        timeout: 10_000,
      },
    );
    expect(JSON.parse(stdout)).toEqual({
      product: "zcode-server",
      version: expect.any(String),
    });
  });

  it("keeps the Feishu SDK as a staged runtime dependency of Server Core", async () => {
    // Bug 原因：SDK 内联进 ESM 后，其 CJS 依赖 require Node 内置模块会抛 Dynamic require；
    // esbuild 懒初始化只跑一次，重试拿到半初始化模块，远端飞书长连接报
    // "EventDispatcher is not a constructor"。SDK 必须保留为裸导入，由 staging 随包携带。
    const source = await readFile(join(runtimeDir, "server-core.js"), "utf8");
    expect(source).not.toContain("@larksuiteoapi/node-sdk/es/index.js");
    expect(source).not.toContain("@larksuiteoapi/node-sdk/lib/index.js");
    expect(collectBareModuleSpecifiers(source)).toContain("@larksuiteoapi/node-sdk");
  });
});
