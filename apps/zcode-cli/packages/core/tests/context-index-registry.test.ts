import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_SQLITE_FILE,
  ContextIndexer,
  createPromptEnhanceRunner,
  INDEX_SETTINGS_FILE,
  forgetIndexEntry,
  isIndexEnabled,
  readIndexDeletionTarget,
  readIndexSettings,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
  type ContextQueryResult,
} from "@zcode/context-engine";
import { SearchSymbolsOutputSchema, createSessionId, createTraceId } from "@zcode/contracts";
import type { PromptEnhanceStreamEvent, ZCodeWorkspaceModelMessage } from "@zcode/shared";
import { ZCODE_CONTEXT_INDEX_ROOT_ENV } from "@zcode/shared/node";
import {
  ContextIndexDisabledError,
  configureContextEngineRetrieval,
  disposeContextEngines,
  getContextEngine,
  isContextIndexEnabledForWorkspace,
  peekContextEngine,
  setContextIndexEnabledForWorkspace,
} from "../src/context-engine/index.js";
import { isToolHandlerFailureValue } from "../src/tool/handlers/context-common.js";
import { getRepoMapHandler } from "../src/tool/handlers/get-repo-map.js";
import { readSymbolSliceHandler } from "../src/tool/handlers/read-symbol-slice.js";
import { searchGitLineageHandler } from "../src/tool/handlers/search-git-lineage.js";
import { searchSymbolsHandler, searchSymbolsToolEntry } from "../src/tool/handlers/search-symbols.js";
import { traceReferencesHandler } from "../src/tool/handlers/trace-references.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
import { MemoryFileSystem } from "./memory-test-utils.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await disposeContextEngines();
  configureContextEngineRetrieval({ embeddingProvider: null });
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createToolContext(workspaceRoot: string, contextIndexRoot: string): ToolExecutionContext {
  return {
    toolCallId: "tool-index-registry",
    traceId: createTraceId(),
    sessionId: createSessionId(),
    abortSignal: new AbortController().signal,
    workingDirectory: workspaceRoot,
    workspaceRoot,
    contextIndexRoot,
  };
}

describe("工作区索引开关注册表（index-settings.json）", () => {
  it("默认 false：任何工作区在写入前都是未启用，读取不存在文件返回空表", async () => {
    const indexRoot = await makeTempDir("zcode-idx-reg-root-");
    const workspace = await makeTempDir("zcode-idx-reg-ws-");

    expect(isIndexEnabled(indexRoot, workspace)).toBe(false);
    expect((await readIndexSettings(indexRoot)).workspaces).toEqual({});
  });

  it("原子往返：写入一个工作区后只落一份整文件，没有残留临时文件", async () => {
    const indexRoot = await makeTempDir("zcode-idx-reg-root-");
    const workspace = await makeTempDir("zcode-idx-reg-ws-");
    const key = resolveWorkspaceIndexKey(workspace);

    await setIndexEnabled(indexRoot, workspace, true);
    expect(isIndexEnabled(indexRoot, workspace)).toBe(true);

    const raw = JSON.parse(await readFile(join(indexRoot, INDEX_SETTINGS_FILE), "utf-8")) as {
      version: number;
      workspaces: Record<string, { enabled: boolean; updatedAt: number }>;
    };
    expect(raw.version).toBe(1);
    expect(raw.workspaces[key]?.enabled).toBe(true);
    expect(typeof raw.workspaces[key]?.updatedAt).toBe("number");
    // tmp + rename 的语义：目录里只剩正式文件，没有 `.tmp` 半成品。
    expect(await readdir(indexRoot)).toEqual([INDEX_SETTINGS_FILE]);

    await setIndexEnabled(indexRoot, workspace, false);
    expect(isIndexEnabled(indexRoot, workspace)).toBe(false);
    expect((await readIndexSettings(indexRoot)).workspaces[key]?.enabled).toBe(false);
  });

  for (const initial of ["absent", "legacy", "enabled", "disabled"] as const) {
    it(`删除从 ${initial} 准入，排空期间的关开再关闭不能被旧删除清掉`, async () => {
      const root = await makeTempDir("zcode-idx-delete-root-");
      const workspace = await makeTempDir("zcode-idx-delete-ws-");
      const key = resolveWorkspaceIndexKey(workspace);
      const entry = async () => (await readIndexSettings(root)).workspaces[key] ?? null;
      if (initial === "legacy") {
        await writeFile(join(root, INDEX_SETTINGS_FILE), JSON.stringify({
          version: 1, workspaces: { [key]: { enabled: true, updatedAt: 1 } },
        }));
      } else if (initial !== "absent") {
        await setIndexEnabled(root, workspace, true);
        if (initial === "disabled") await setIndexEnabled(root, workspace, false);
      }

      const target = await readIndexDeletionTarget(root, workspace);
      expect(target).toEqual(await entry());
      await setIndexEnabled(root, workspace, false, target);
      // 旧删除此时等待释放借用和摘要，外部窗口不受本地命令链约束。
      await setIndexEnabled(root, workspace, true);
      const replacement = await entry();
      const cleanup = vi.fn(async () => {});
      await expect(setIndexEnabled(root, workspace, false, target)).rejects.toThrow(/authorization changed/u);
      expect(await entry()).toEqual(replacement);
      await expect(forgetIndexEntry(root, workspace, cleanup, target)).rejects.toThrow();
      await setIndexEnabled(root, workspace, false);
      const disabled = await entry();
      await expect(forgetIndexEntry(root, workspace, cleanup, target)).rejects.toThrow(/authorization changed/u);
      expect(cleanup).not.toHaveBeenCalled();
      expect(await entry()).toEqual(disabled);
      await forgetIndexEntry(root, workspace, cleanup, disabled);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(await entry()).toBeNull();

      // 两条删除都在同一代准入。前一条已清盘时后一条幂等成功，不能再执行清盘回调。
      await setIndexEnabled(root, workspace, false, disabled);
      await forgetIndexEntry(root, workspace, cleanup, disabled);
      expect(cleanup).toHaveBeenCalledTimes(1);
      // 只有条目不见了不能证明目录也归旧代；旧命令不得清理来历不明的目录。
      await mkdir(join(root, key));
      await expect(forgetIndexEntry(root, workspace, cleanup, disabled)).rejects.toThrow(/authorization changed/u);
      expect(cleanup).toHaveBeenCalledTimes(1);
    });
  }

  it("损坏或未知版本一律按未启用处理，且已有 context-v2.sqlite 不代表启用", async () => {
    const indexRoot = await makeTempDir("zcode-idx-reg-root-");
    const workspace = await makeTempDir("zcode-idx-reg-ws-");
    const key = resolveWorkspaceIndexKey(workspace);

    const settingsPath = join(indexRoot, INDEX_SETTINGS_FILE);
    const unknown = JSON.stringify({ version: 2, workspaces: { [key]: { enabled: true, updatedAt: 1 } } });
    for (const raw of ["{ not json", unknown]) {
      await writeFile(settingsPath, raw);
      expect(isIndexEnabled(indexRoot, workspace)).toBe(false);
      expect((await readIndexSettings(indexRoot)).workspaces).toEqual({});
      // 读门禁可以降为关闭，写操作却不能拿空表覆盖原件。
      await expect(readIndexDeletionTarget(indexRoot, workspace)).rejects.toThrow();
      await expect(setIndexEnabled(indexRoot, workspace, true)).rejects.toThrow();
      await expect(forgetIndexEntry(indexRoot, workspace)).rejects.toThrow();
      expect(await readFile(settingsPath, "utf8")).toBe(raw);
    }

    await rm(settingsPath);
    await mkdir(join(indexRoot, key), { recursive: true });
    await writeFile(join(indexRoot, key, CONTEXT_SQLITE_FILE), "");
    expect(isIndexEnabled(indexRoot, workspace)).toBe(false);
  });
});

describe("CLI 索引准入与只读入口", () => {
  it("未启用时四个查询给出同轮替代提示，切片仍可直读，全程不建库", async () => {
    const indexRoot = await makeTempDir("zcode-idx-gate-root-");
    const workspace = await makeTempDir("zcode-idx-gate-ws-");
    const context = createToolContext(workspace, indexRoot);
    const source = "export function alphaGuard() {}";
    context.fileSystemPort = new MemoryFileSystem({ [join(workspace, "alpha.ts")]: `// header\n${source}\n` });

    expect(() => getContextEngine(context)).toThrow(ContextIndexDisabledError);
    expect(() => getContextEngine(context)).toThrow(expect.objectContaining({ code: "index_disabled" }));
    const [symbols, references, repoMap, lineage] = await Promise.all([
      searchSymbolsHandler({ query: "alphaGuard" }, context),
      traceReferencesHandler({ symbol: "alphaGuard" }, context),
      getRepoMapHandler({}, context),
      searchGitLineageHandler({ query: "alphaGuard" }, context),
    ]);
    for (const result of [symbols, references, repoMap, lineage]) {
      if (!isToolHandlerFailureValue(result)) throw new Error("expected index_disabled");
      expect(result.message).toMatch(/^context_tool_index_disabled: [^\r\n]+$/u);
      expect(result.message).toContain("Settings → Context Engine");
      expect(result.message).toContain(result === repoMap ? "Glob" : "Grep");
      expect(result.message).toContain("Read");
    }
    const slice = await readSymbolSliceHandler({ file_path: "alpha.ts", start_line: 2, end_line: 2 }, context);
    expect(slice).toMatchObject({ file_path: "alpha.ts", content: `2\t${source}`, line_count: 1 });
    expect(await readdir(indexRoot)).toEqual([]);
    // 关闭时 peek 总是拒绝；仅写入开关后再查，才能发现曾被错误缓存的实例。
    await setContextIndexEnabledForWorkspace(context, true);
    expect(peekContextEngine(context)).toBeUndefined();
    expect(await readdir(indexRoot)).toEqual([INDEX_SETTINGS_FILE]);
  });

  it("取消后五个在途工具都拒绝迟到的成功结果，不能转成零命中或降级提示", async () => {
    const workspace = await makeTempDir("zcode-idx-cancel-ws-");
    const context = createToolContext(workspace, await makeTempDir("zcode-idx-cancel-root-"));
    const controller = new AbortController();
    context.abortSignal = controller.signal;
    await setContextIndexEnabledForWorkspace(context, true);
    const engine = getContextEngine(context);
    const release = Promise.withResolvers<void>();
    const entered: string[] = [];
    const pending = async (name: string) => {
      entered.push(name);
      await release.promise; // 故意无视 signal，确保测到的是 await 之后的取消检查。
    };
    engine.queryContext = async () => {
      await pending("search");
      return { items: [], total: 0 };
    };
    engine.traceReferences = async ({ symbol }) => {
      await pending("trace");
      return { symbol, definitions: [], callSites: [], filesScanned: 0, truncated: false };
    };
    engine.getRepoSymbolMap = async () => {
      await pending("map");
      return { text: "", fileCount: 0, symbolCount: 0 };
    };
    engine.queryLineage = async () => {
      await pending("history");
      return { items: [], total: 0, indexedCommits: 0 };
    };
    const files = new MemoryFileSystem({ [join(workspace, "entry.ts")]: "const marker = 1;" });
    const read = files.readTextFileRange.bind(files);
    files.readTextFileRange = async (request) => {
      await pending("slice");
      return read(request);
    };
    context.fileSystemPort = files;
    const results = Promise.allSettled([
      searchSymbolsHandler({ query: "marker" }, context),
      traceReferencesHandler({ symbol: "marker" }, context),
      getRepoMapHandler({}, context),
      searchGitLineageHandler({ query: "marker" }, context),
      readSymbolSliceHandler({ file_path: "entry.ts", start_line: 1, end_line: 1 }, context),
    ]);
    const reason = new Error("cancel this tool batch");
    controller.abort(reason);
    release.resolve();
    expect(entered.toSorted()).toEqual(["history", "map", "search", "slice", "trace"]);
    for (const outcome of await results) {
      if (outcome.status !== "rejected") throw new Error("cancelled tool returned a result");
      expect(outcome.reason).toBe(reason);
    }
    expect(peekContextEngine(context)).toBe(engine);
  });

  it("同路径本机和远端的零命中结构相同，但降级和模型使用标志只跟随原结果对象", async () => {
    const workspace = await makeTempDir("zcode-idx-owner-ws-");
    const local = createToolContext(workspace, await makeTempDir("zcode-idx-owner-root-"));
    const remote = { ...local, workspaceIdentity: "workspace-a", remoteSessionId: "connection-1" };
    await setContextIndexEnabledForWorkspace(local, true);
    const localEngine = getContextEngine(local);
    const remoteEngine = getContextEngine(remote);
    expect(remoteEngine).not.toBe(localEngine);
    expect(peekContextEngine({ ...remote, workspaceIdentity: " workspace-a " })).toBe(remoteEngine);
    expect(peekContextEngine({ ...remote, workspaceIdentity: "workspace-b" })).toBeUndefined();
    expect(peekContextEngine({ ...remote, remoteSessionId: "connection-2" })).toBeUndefined();

    const ready = { workspacePath: workspace, ready: true, indexing: false, fileCount: 1, symbolCount: 1, lastIndexedAt: 1 };
    localEngine.getStatus = () => ready;
    remoteEngine.getStatus = () => ({ ...ready, truncated: true });
    localEngine.queryContext = async () => ({ items: [], total: 0, usedVectors: false });
    remoteEngine.queryContext = async () => ({ items: [], total: 0, usedVectors: true, usedRerank: false });
    const input = { query: "missing" };
    const partial = await searchSymbolsHandler(input, remote);
    const complete = await searchSymbolsHandler(input, local);
    const parsed = SearchSymbolsOutputSchema.parse(partial);
    expect(partial).toStrictEqual({ ...input, hits: [], total: 0, truncated: false });
    expect(complete).toStrictEqual(partial);
    expect(complete).not.toBe(partial);
    // 严格 schema 的副本没有本次查询的元数据；不能用 query、JSON 内容或最后一次查询作键。
    const format = searchSymbolsToolEntry.formatModelContent!;
    expect(format(parsed)).not.toMatch(/Index fallback status:|usedVectors=|usedRerank=/u);
    const readyText = format(complete);
    expect(readyText).toContain('hits="0" usedVectors="false"');
    expect(readyText).toContain("No indexed symbol matched");
    expect(readyText).not.toMatch(/Index fallback status:|usedRerank=/u);
    const degradedText = format(partial);
    expect(degradedText).toContain('hits="0" usedVectors="true" usedRerank="false"');
    expect(degradedText).toContain("Index fallback status: partial.");
    expect(degradedText).toContain("read_symbol_slice");
    expect(degradedText).not.toContain("No indexed symbol matched");
  });

  it("直读后先截断再撤权，只向模型回放实际读到的相对路径和行，复用 ID 的失败切片不继承证据", async () => {
    let status: "partial" | "index_disabled" | undefined;
    const prompts: ZCodeWorkspaceModelMessage[][] = [];
    const events: PromptEnhanceStreamEvent[] = [];
    const runner = createPromptEnhanceRunner({
      formatError: String,
      prepare: () => ({
        index: {
          query: async () => ({ total: 1, items: [{
            filePath: "retired.ts", startLine: 1, endLine: 20, score: 1, snippet: "retired body",
          }] }),
          queryLineage: async () => ({ total: 0, items: [], indexedCommits: 0 }),
        },
        readIndexStatus: () => status,
        indexFailure: () => "unavailable",
        async readSlice(file) {
          if (file !== "live.ts") {
            status = "index_disabled";
            return { text: `Unreadable: ${file}` };
          }
          status = "partial";
          return { text: "2: verified", range: { start: 2, end: 2, body: "2: verified" } };
        },
        async generate({ messages }) {
          prompts.push(messages);
          if (prompts.length === 3) return "Check @live.ts:2 and @retired.ts:3.";
          const call = {
            id: "read", name: "read_symbol_slice", providerReplay: { google: { thoughtSignature: "oldReplay" } },
            input: { file_path: prompts.length === 1 ? "oldAlias/../live.ts" : "retired.ts", start_line: 2, end_line: 20 },
          };
          return { text: "oldRestatement", toolCalls: [call] };
        },
      }),
    });
    runner.subscribe((event) => events.push(event));
    try {
      await runner.enhance({ requestId: "revoke", workspacePath: tmpdir(), draft: "check", mode: "deep" });
      expect(prompts).toHaveLength(3);
      expect(JSON.stringify(prompts[1])).toContain("Index fallback status: partial.");
      for (const messages of prompts.slice(1)) {
        expect(JSON.stringify(messages)).not.toMatch(/oldAlias|oldReplay|oldRestatement/u);
        expect(messages[2]).toEqual({ role: "assistant", content: "", toolCalls: [{
          id: "read", name: "read_symbol_slice", input: { file_path: "live.ts", start_line: 2, end_line: 2 },
        }] });
        expect(messages[3]).toMatchObject({ role: "tool", toolCallId: "read", content: "2: verified" });
      }
      expect(JSON.stringify(prompts[2])).not.toContain("retired.ts");
      expect(events.at(-1)).toMatchObject({
        type: "done", text: "Check @live.ts:2 and retired.ts.",
        metadata: { indexStatus: "index_disabled", groundedFiles: ["live.ts"], strippedCitationCount: 1 },
      });
    } finally {
      runner.dispose();
    }
  });

  it("精排等待中切换 A → B → A，旧查询只能向工具交付原词法命中", async () => {
    const workspace = await makeTempDir("zcode-idx-model-ws-");
    const context = createToolContext(workspace, await makeTempDir("zcode-idx-model-root-"));
    await writeFile(join(workspace, "entry.ts"), "export const expiryMarker = 42;\n");
    await writeFile(join(workspace, "other.ts"), "export const unrelated = 7;\n");
    await setContextIndexEnabledForWorkspace(context, true);
    const engine = getContextEngine(context);
    await engine.refresh(workspace);
    const input = { query: "expiryMarker unrelated" };
    const baseline = await searchSymbolsHandler(input, context);
    expect(SearchSymbolsOutputSchema.parse(baseline).hits).toHaveLength(2);

    const modelA = {
      modelKey: "test:a", dimensions: 2,
      embed: async (texts: readonly string[]) => texts.map(() => new Float32Array([1, 0])),
    };
    const entered = Promise.withResolvers<{ docs: readonly string[]; signal?: AbortSignal }>();
    const release = Promise.withResolvers<void>();
    engine.updateRetrievalConfig({
      embeddingProvider: modelA,
      rerankProvider: {
        modelKey: "test:rank",
        async rerank(_query, docs, _topN, signal) {
          entered.resolve({ docs, signal });
          await release.promise;
          return docs.map((_, index) => ({ index, score: index + 1 }));
        },
      },
    });
    try {
      await vi.waitFor(() => {
        expect(engine.getStatus(workspace)).toMatchObject({
          vectorIndexing: false, readyChannels: { vectors: true },
        });
      }, { timeout: 5_000 });
      const pending = searchSymbolsHandler(input, context);
      const { docs, signal } = await entered.promise;
      expect(docs.join("\n")).toContain("unrelated");
      // 同维度的旧向量仍在磁盘；新模型还未派发，不能按总数宣称向量通道已就绪。
      const count = engine.getStatus(workspace).vectorCount;
      expect(count).toBeGreaterThan(0);
      engine.updateRetrievalConfig({ embeddingProvider: { ...modelA, modelKey: "test:b" } });
      expect(engine.getStatus(workspace)).toMatchObject({
        ready: true, vectorCount: count, readyChannels: { vectors: false },
      });
      engine.updateRetrievalConfig({ embeddingProvider: modelA });
      expect(signal?.aborted).toBe(true);
      expect(engine.getStatus(workspace).readyChannels?.vectors).toBe(true);
      release.resolve();
      const result = await pending;
      expect(result).toStrictEqual(baseline);
      const text = searchSymbolsToolEntry.formatModelContent!(result);
      expect(text).toContain('usedVectors="false"');
      expect(text).not.toMatch(/usedRerank="true"|Index fallback status:|unrelated/u);
    } finally {
      release.resolve();
    }
  }, 15_000);

  it("显式根和环境根隔离同一路径，不借用会话记忆目录或其他根的驻留引擎", async () => {
    const rootA = await makeTempDir("zcode-idx-a-");
    const rootB = await makeTempDir("zcode-idx-b-");
    const workspaceRoot = await makeTempDir("zcode-idx-ws-");
    const memoryRoot = await makeTempDir("zcode-idx-mem-");
    vi.stubEnv(ZCODE_CONTEXT_INDEX_ROOT_ENV, rootB);
    const a = { workspaceRoot, memoryRoot, contextIndexRoot: rootA };
    const b = { workspaceRoot, memoryRoot };
    await setIndexEnabled(rootA, workspaceRoot, true);
    expect(isContextIndexEnabledForWorkspace(a)).toBe(true);
    expect(peekContextEngine(a)).toBeUndefined();
    const engine = getContextEngine(a);
    expect(engine.getLineageStatus(workspaceRoot)).toEqual({ indexing: false, indexedCommits: 0 });
    expect(engine.getStatus(workspaceRoot)).toMatchObject({ indexing: false, ready: false });
    expect(await readdir(rootA)).toEqual([INDEX_SETTINGS_FILE]);
    expect(isContextIndexEnabledForWorkspace(b)).toBe(false);
    expect(peekContextEngine(b)).toBeUndefined();
    expect(() => getContextEngine(b)).toThrow(ContextIndexDisabledError);
    expect(await readdir(rootB)).toEqual([]);
    await setIndexEnabled(rootB, workspaceRoot, true);
    expect(peekContextEngine(b)).toBeUndefined();
    const engineB = getContextEngine(b);
    expect(engineB).not.toBe(engine);
    expect(peekContextEngine(a)).toBe(engine);
    expect(peekContextEngine(workspaceRoot)).toBeUndefined();

    // 实例不同不代表库不同。两个根都建完空仓后，只给 B 派发写后通知，再核对两边的磁盘和计数。
    await engine.refresh(workspaceRoot);
    await engineB.refresh(workspaceRoot);
    await writeFile(join(workspaceRoot, "onlyB.ts"), "export const onlyB = 1;\n");
    const writeTarget = peekContextEngine(b);
    expect(writeTarget).toBe(engineB);
    await writeTarget!.applyFileChanges(workspaceRoot, ["onlyB.ts"]);
    expect(engine.getStatus(workspaceRoot)).toMatchObject({ ready: true, fileCount: 0 });
    expect(engineB.getStatus(workspaceRoot)).toMatchObject({ ready: true, fileCount: 1 });
    for (const root of [rootA, rootB]) {
      expect(existsSync(join(root, resolveWorkspaceIndexKey(workspaceRoot), CONTEXT_SQLITE_FILE))).toBe(true);
    }
    await setContextIndexEnabledForWorkspace(b, false);
    expect(peekContextEngine(b)).toBeUndefined();
    expect(peekContextEngine(a)).toBe(engine);
    expect(await readdir(memoryRoot)).toEqual([]);
  });

  it("即使两次调用之间已关闭再启用，也不能让旧引用接单", async () => {
    const indexRoot = await makeTempDir("zcode-idx-generation-");
    const workspace = await makeTempDir("zcode-idx-ws-");
    const context = createToolContext(workspace, indexRoot);
    await setIndexEnabled(indexRoot, workspace, true);
    const key = resolveWorkspaceIndexKey(workspace);
    const firstEnablementId = (await readIndexSettings(indexRoot)).workspaces[key]?.enablementId;
    expect(firstEnablementId).toEqual(expect.any(String));
    // 只挂起底层查询，保留真实的 facade 借用、磁盘开关和归还逻辑。
    const pending = Promise.withResolvers<ContextQueryResult>();
    const last = Promise.withResolvers<ContextQueryResult>();
    const query = vi.spyOn(ContextIndexer.prototype, "queryContext")
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(last.promise);
    const dispose = vi.spyOn(ContextIndexer.prototype, "dispose");
    try {
      const previous = getContextEngine(context);
      const oldQuery = async () => previous.queryContext({ workspacePath: workspace, query: "stale" });
      const writeBack = previous.applyFileChanges;
      const borrowed = oldQuery();
      const lastBorrowed = oldQuery();
      expect(query).toHaveBeenCalledTimes(2);
      await setIndexEnabled(indexRoot, workspace, true);
      expect(getContextEngine(context)).toBe(previous);

      // 中间不调 get/peek：旧引用本身必须挡住换代，不能靠其他调用顺便摘掉实例。
      await setIndexEnabled(indexRoot, workspace, false);
      await setIndexEnabled(indexRoot, workspace, true);
      const secondEnablementId = (await readIndexSettings(indexRoot)).workspaces[key]?.enablementId;
      expect(secondEnablementId).toEqual(expect.any(String));
      expect(secondEnablementId).not.toBe(firstEnablementId);
      await expect(oldQuery()).rejects.toMatchObject({ code: "context_engine_retired" });
      expect(peekContextEngine(context)).toBeUndefined();
      const current = getContextEngine(context);
      expect(current).not.toBe(previous);
      const lateWrite = async () => writeBack(workspace, ["late.ts"]);
      await expect(lateWrite()).rejects.toMatchObject({ code: "context_engine_retired" });
      expect(query).toHaveBeenCalledTimes(2);
      expect(dispose).not.toHaveBeenCalled();

      pending.resolve({ items: [], total: 0 });
      await borrowed;
      // 摘下实例不是关库时机。最后一个借用即使失败，也要归还引用且只触发一次释放。
      expect(dispose).not.toHaveBeenCalled();
      const failure = new Error("retired query failed");
      last.reject(failure);
      await expect(lastBorrowed).rejects.toBe(failure);
      expect(dispose).toHaveBeenCalledTimes(1);
      await previous.dispose();
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(peekContextEngine(context)).toBe(current);
      expect(await readdir(indexRoot)).toEqual([INDEX_SETTINGS_FILE]);
    } finally {
      pending.resolve({ items: [], total: 0 });
      last.resolve({ items: [], total: 0 });
      query.mockRestore();
      dispose.mockRestore();
    }
  });

  it("外部关闭后驻留引擎不再接查询、写回或模型热更新，磁盘库仍保留", async () => {
    const indexRoot = await makeTempDir("zcode-idx-toggle-root-");
    const workspace = await makeTempDir("zcode-idx-toggle-ws-");
    const context = createToolContext(workspace, indexRoot);
    await writeFile(join(workspace, "beta.ts"), "export const betaMarker = 1;\n");
    await setContextIndexEnabledForWorkspace(context, true);
    const engine = getContextEngine(context);
    await engine.refresh(workspace);
    expect(engine.getStatus(workspace)).toMatchObject({ ready: true, fileCount: 1 });
    expect(peekContextEngine(context)).toBe(engine);

    // 模拟 Host 直接提交禁用，不能依赖 CLI 自己的开关 setter 清缓存。
    await setIndexEnabled(indexRoot, workspace, false);
    const embed = vi.fn(async (texts: readonly string[]) => texts.map(() => new Float32Array([1, 0])));
    const nextEmbedding = { modelKey: "test:disabled", embed };
    // 旧 facade 的每个入口都要复核授权代；不能只靠下一次 get/peek 才退休。
    await expect((async () => engine.queryContext({ workspacePath: workspace, query: "betaMarker" }))())
      .rejects.toMatchObject({ code: "context_engine_retired" });
    await expect((async () => engine.applyFileChanges(workspace, ["late.ts"]))())
      .rejects.toMatchObject({ code: "context_engine_retired" });
    expect(() => engine.updateRetrievalConfig({ embeddingProvider: nextEmbedding })).toThrow(
      expect.objectContaining({ code: "context_engine_retired" }),
    );
    configureContextEngineRetrieval({ embeddingProvider: nextEmbedding });
    expect(peekContextEngine(context)).toBeUndefined();
    expect(() => getContextEngine(context)).toThrow(ContextIndexDisabledError);
    expect(await searchSymbolsHandler({ query: "betaMarker" }, context)).toMatchObject({
      result: false, message: expect.stringContaining("context_tool_index_disabled"),
    });
    expect(embed).not.toHaveBeenCalled();
    expect(existsSync(join(indexRoot, resolveWorkspaceIndexKey(workspace), CONTEXT_SQLITE_FILE))).toBe(true);
  });
});
