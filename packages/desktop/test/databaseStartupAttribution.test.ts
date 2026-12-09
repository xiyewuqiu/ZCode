import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { classifyUnexpectedProcessExit, extractProcessSystemCode } from "@zcode/shared";
import { ZCodeStorageStartupGate } from "../../services/src/zcode-agent/zcodeStorageStartupGate.js";
import { createStorageScanWorkerRunner } from "../src/main/storageScanWorkerClient.js";

describe("worker & subprocess startup attribution", () => {
  it("区分 pre-handshake crash、silent exit 0 与 post-handshake transport_closed", () => {
    expect(
      classifyUnexpectedProcessExit({ handshakeReceived: false, code: 1 }),
    ).toBe("bootstrap_crash_before_handshake");
    expect(
      classifyUnexpectedProcessExit({ handshakeReceived: false, code: 0 }),
    ).toBe("silent_exit_without_verdict");
    expect(
      classifyUnexpectedProcessExit({ handshakeReceived: true, code: 0 }),
    ).toBe("silent_exit_without_verdict");
    expect(
      classifyUnexpectedProcessExit({ handshakeReceived: true, code: 1 }),
    ).toBe("transport_closed");
    expect(
      extractProcessSystemCode({
        code: 1,
        stderrTail: "TypeError [ERR_INVALID_ARG_VALUE]: The argument 'filename' must be a file URL",
      }),
    ).toBe("ERR_INVALID_ARG_VALUE");
    expect(extractProcessSystemCode({ code: 0 })).toBe("EXIT_0_NO_VERDICT");
  });

  it("prepareSessionStorage 保留 pre-handshake 崩溃 stderr 并精准归因 silent exit 0", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-storage-attribution-"));
    const crashEntry = join(tempDir, "crash.cjs");
    const silentZeroEntry = join(tempDir, "silent-zero.cjs");
    const postHandshakeEntry = join(tempDir, "post-handshake.cjs");

    writeFileSync(
      crashEntry,
      'process.stderr.write("ERR_INVALID_ARG_VALUE: createRequire(undefined)\\n", () => process.exit(1));',
      "utf8",
    );
    writeFileSync(
      silentZeroEntry,
      'process.exit(0);',
      "utf8",
    );
    writeFileSync(
      postHandshakeEntry,
      `process.stdout.write(${JSON.stringify(
        JSON.stringify({ method: "startup/storagePath", params: { path: "/tmp/sessions.sqlite" } }),
      )} + "\\n", () => { process.exit(2); });`,
      "utf8",
    );

    let activeEntry = crashEntry;
    vi.resetModules();
    vi.doMock("@zcode/services/storage-startup", async () => {
      const actual = await vi.importActual<typeof import("@zcode/services/storage-startup")>(
        "@zcode/services/storage-startup",
      );
      return {
        ...actual,
        resolveDefaultZCodeAgentCommand: () => ({
          supportsStorageStartup: true,
          storagePreparationEntry: activeEntry,
          cwd: tempDir,
          env: {},
        }),
      };
    });

    try {
      const { prepareSessionStorage } = await import(
        "../src/host/database-startup/storagePreparationProcesses.js"
      );

      let crashError: Record<string, unknown> | undefined;
      await prepareSessionStorage({
        cwd: tempDir,
        signal: new AbortController().signal,
        report: () => {},
        observePath: async () => {},
      }).catch((err) => {
        crashError = err;
      });
      expect(crashError?.kind).toBe("bootstrap_crash_before_handshake");
      expect(crashError?.code).toBe("ERR_INVALID_ARG_VALUE");
      expect(crashError?.workerExitCode).toBe(1);
      expect(crashError?.handshakeReceived).toBe(false);
      expect(String(crashError?.workerStderr ?? "")).toContain("ERR_INVALID_ARG_VALUE");

      activeEntry = silentZeroEntry;
      let silentError: Record<string, unknown> | undefined;
      await prepareSessionStorage({
        cwd: tempDir,
        signal: new AbortController().signal,
        report: () => {},
        observePath: async () => {},
      }).catch((err) => {
        silentError = err;
      });
      expect(silentError?.kind).toBe("silent_exit_without_verdict");
      expect(silentError?.code).toBe("EXIT_0_NO_VERDICT");
      expect(silentError?.workerExitCode).toBe(0);

      activeEntry = postHandshakeEntry;
      let postError: Record<string, unknown> | undefined;
      await prepareSessionStorage({
        cwd: tempDir,
        signal: new AbortController().signal,
        report: () => {},
        observePath: async () => {},
      }).catch((err) => {
        postError = err;
      });
      expect(postError?.kind).toBe("transport_closed");
      expect(postError?.code).toBe("EXIT_2");
      expect(postError?.handshakeReceived).toBe(true);
    } finally {
      vi.doUnmock("@zcode/services/storage-startup");
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  it("createStorageScanWorkerRunner 遇到 silent exit 0 必须立即失败归因而不是永久挂起", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-scan-worker-"));
    const workerFile = join(tempDir, "silent-worker.mjs");
    writeFileSync(
      workerFile,
      'process.stderr.write("worker channel lost\\n", () => process.exit(0));',
      "utf8",
    );

    try {
      const runner = createStorageScanWorkerRunner({ workerUrl: pathToFileURL(workerFile) });
      let rejected: Record<string, unknown> | undefined;
      await runner
        .run({ roots: [], signal: new AbortController().signal, onProgress: () => {} })
        .catch((err) => {
          rejected = err;
        });
      expect(rejected?.kind).toBe("silent_exit_without_verdict");
      expect(rejected?.workerExitCode).toBe(0);
      expect(String(rejected?.workerStderr ?? "")).toContain("worker channel lost");
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  it("ZCodeStorageStartupGate.dispose 根据首帧状态与退出码给出明确失败原因", () => {
    const preHandshakeCrash = new ZCodeStorageStartupGate(true);
    preHandshakeCrash.dispose({ code: 1 });
    expect(preHandshakeCrash.snapshot?.errorCode).toBe("bootstrap_crash_before_handshake");
    expect(preHandshakeCrash.snapshot?.systemCode).toBe("EXIT_1");

    const silentExit = new ZCodeStorageStartupGate(true);
    silentExit.dispose({ code: 0 });
    expect(silentExit.snapshot?.errorCode).toBe("silent_exit_without_verdict");

    const postHandshakeDisconnect = new ZCodeStorageStartupGate(true);
    postHandshakeDisconnect.accept({
      schemaVersion: 1,
      attemptId: "att-1",
      sequence: 1,
      databaseId: "db-1",
      databaseKind: "session",
      phase: "checking",
      elapsedMs: 1,
    });
    postHandshakeDisconnect.dispose({ code: 1 });
    expect(postHandshakeDisconnect.snapshot?.errorCode).toBe("transport_closed");
  });
});
