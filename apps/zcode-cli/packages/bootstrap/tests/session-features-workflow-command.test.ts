import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  SESSION_ENTRY_SESSION_FEATURES,
  getCurrentModelInvocationContext,
  type ModelRequestSessionFeature,
} from "@zcode/contracts";
import { createRegistryBackedTestApp as createZCodeApp } from "./helpers/registry-backed-test-app.js";

// docs/design/v2/model/session-features-header.md 的装配层一半：内置 `/workflow` 的展开处
// （create-app.ts 的 builtin prompt resolver）打 workflow_cmd，先于 executeTurn，所以敲命令那一轮的
// 首个模型请求就带上；灰度关闭、命令不展开时不打。

async function withApp(
  runtimeConfig: Record<string, unknown>,
  run: (input: {
    app: Awaited<ReturnType<typeof createZCodeApp>>;
    seen: Array<readonly ModelRequestSessionFeature[] | undefined>;
    sessionStore: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "zcode-session-features-"));
  const sessionStore = await createSqliteSessionStore({ dbPath: ":memory:" });
  const seen: Array<readonly ModelRequestSessionFeature[] | undefined> = [];
  try {
    const app = await createZCodeApp({
      env: {},
      modelExecutor: {
        async generateText() {
          seen.push(getCurrentModelInvocationContext()?.modelRequestSessionFeatures);
          return {
            finishReason: "stop",
            text: "ok",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          } as never;
        },
      },
      runtimeConfig: {
        workingDirectory: root,
        titleGeneration: { enabled: false },
        // 修复原因（2026-12-22，run 51008651518）：本用例按「请求次数」断言
        // [undefined, undefined, ["workflow_cmd"], ["workflow_cmd"]]，但 Memory 默认开启
        //（contracts/src/config/index.ts 的 features.memory=true），且 runtime-config 会注入
        // cliStorageRoot；于是每轮成功 turn 都会 scheduleProjectMemoryExtraction
        //（core/src/runtime/methods/turn.ts:1014-1019），用户 prose ≥3 词即触发
        //（core/src/memory/extraction.ts:8）。Extraction 复用 runtime model 句柄、带会话能力
        // 标签（runtime-model.ts:85-90），于是多出第 5 次请求。
        // 同包计数敏感用例早已显式关闭（见 session-persistence.test.ts「后台 Memory Extraction
        // 是独立请求链，需显式关闭，避免消费 Main fixture」），本文件漏了。
        memory: { enabled: false },
        ...runtimeConfig,
      },
      sessionStore,
      skipUserConfig: true,
    });
    try {
      await run({ app, seen, sessionStore });
    } finally {
      await app.close();
    }
  } finally {
    sessionStore.close();
    await rm(root, { force: true, recursive: true });
  }
}

async function featureEntries(
  sessionStore: Awaited<ReturnType<typeof createSqliteSessionStore>>,
  sessionId: string,
) {
  const entries = await sessionStore.sessionEntries?.({
    sessionID: sessionId as never,
    type: SESSION_ENTRY_SESSION_FEATURES,
  });
  return (entries ?? []).map((entry) => entry.data);
}

describe("`/workflow` 展开时打 workflow_cmd", () => {
  it("prose 请求不打；`/workflow` 那一轮的首个请求就带上，之后保持，并落 entry", async () => {
    await withApp({ dynamicWorkflowEnabled: true }, async ({ app, seen, sessionStore }) => {
      await app.submitPrompt("hello");
      await app.submitPrompt("use a workflow to ship it");
      await app.submitPrompt("/workflow ship it");
      await app.submitPrompt("thanks");
      expect(seen).toEqual([undefined, undefined, ["workflow_cmd"], ["workflow_cmd"]]);
      expect(await featureEntries(sessionStore, app.sessionId)).toEqual([
        { features: ["workflow_cmd"] },
      ]);
    });
  });

  it("首轮就是 `/workflow`：打点先于会话落盘，entry 由首次持久化补写", async () => {
    await withApp({ dynamicWorkflowEnabled: true }, async ({ app, seen, sessionStore }) => {
      await app.submitPrompt("/workflow ship it");
      expect(seen).toEqual([["workflow_cmd"]]);
      expect(await featureEntries(sessionStore, app.sessionId)).toEqual([
        { features: ["workflow_cmd"] },
      ]);
    });
  });

  it("灰度关闭时命令不展开，也不打标签", async () => {
    await withApp({ dynamicWorkflowEnabled: false }, async ({ app, seen, sessionStore }) => {
      await app.submitPrompt("/workflow ship it");
      expect(seen).toEqual([undefined]);
      expect(await featureEntries(sessionStore, app.sessionId)).toEqual([]);
    });
  });
});
