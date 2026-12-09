import { SqliteSessionStore } from "../../src/storage/index.ts";

process.send?.({ type: "ready" });
process.once("message", async (message: { dbPath?: unknown; type?: unknown }) => {
  if (message.type !== "start" || typeof message.dbPath !== "string") {
    process.exitCode = 1;
    process.disconnect?.();
    return;
  }

  try {
    let initialized = false;
    const store = await SqliteSessionStore.openStartup(
      { dbPath: message.dbPath },
      { onProgress: (progress) => { if (progress.phase === "ready") initialized = progress.initialized === true; } },
    );
    store.close();
    process.send?.({ result: { initialized, ok: true }, type: "result" });
  } catch (error) {
    process.send?.({
      result: {
        kind:
          typeof error === "object" && error !== null && "kind" in error
            ? String(error.kind)
            : undefined,
        message: error instanceof Error ? error.message : String(error),
        ok: false,
      },
      type: "result",
    });
  } finally {
    process.disconnect?.();
  }
});
