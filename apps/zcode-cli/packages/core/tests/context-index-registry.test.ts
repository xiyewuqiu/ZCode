import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INDEX_SETTINGS_FILE,
  isIndexEnabled,
  readIndexSettings,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
} from "@zcode/context-engine";
import type { TraceId } from "@zcode/contracts";
import {
  ContextIndexDisabledError,
  disposeContextEngines,
  getContextEngine,
  peekContextEngine,
  setContextIndexEnabledForWorkspace,
} from "../src/context-engine/index.js";
import { searchSymbolsHandler } from "../src/tool/handlers/search-symbols.js";
import { isToolHandlerFailureValue } from "../src/tool/handlers/context-common.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

/**
 * 索引默认关闭（v3 M4 产品硬约束）的回归：
 *
 * 1. 开关文件原子往返、默认 false、损坏/未知版本一律 false；
 * 2. 磁盘上已有 `context-v2.sqlite` 不代表启用；
 * 3. 未启用时工具调用**不创建引擎、不打开 SQLite**，只返回一行可执行提示；
 * 4. 显式启用后引擎才出现，再次关闭又立刻拒绝。
 *
 * 这些用例刻意只走 `memoryRoot` 隔离根，不碰真实 `~/.zcode/v2/context-index`。
 */

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await disposeContextEngines();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createToolContext(workspaceRoot: string, memoryRoot: string): ToolExecutionContext {
  return {
    toolCallId: "tool-index-registry",
    traceId: "trace-index-registry" as TraceId,
    abortSignal: new AbortController().signal,
    workingDirectory: workspaceRoot,
    workspaceRoot,
    memoryRoot,
    sessionId: "sess-index-registry" as never,
  } as unknown as ToolExecutionContext;
}

/** CLI 侧索引根：`{memoryRoot}/context-index`（与 core 的解析规则一致）。 */
function cliIndexRoot(memoryRoot: string): string {
  return join(memoryRoot, "context-index");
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

  it("损坏或未知版本一律按未启用处理，且已有 context-v2.sqlite 不代表启用", async () => {
    const indexRoot = await makeTempDir("zcode-idx-reg-root-");
    const workspace = await makeTempDir("zcode-idx-reg-ws-");
    const key = resolveWorkspaceIndexKey(workspace);

    await writeFile(join(indexRoot, INDEX_SETTINGS_FILE), "{ not json", "utf-8");
    expect(isIndexEnabled(indexRoot, workspace)).toBe(false);
    expect((await readIndexSettings(indexRoot)).workspaces).toEqual({});

    await writeFile(
      join(indexRoot, INDEX_SETTINGS_FILE),
      JSON.stringify({ version: 2, workspaces: { [key]: { enabled: true, updatedAt: 1 } } }),
      "utf-8",
    );
    expect(isIndexEnabled(indexRoot, workspace)).toBe(false);

    // 历史索引库存在 ≠ 用户启用过：默认关闭是产品事实，不能让旧库自动复活。
    await writeFile(join(indexRoot, INDEX_SETTINGS_FILE), "{}", "utf-8");
    await mkdir(join(indexRoot, key), { recursive: true });
    await writeFile(join(indexRoot, key, "context-v2.sqlite"), "", "utf-8");
    expect(isIndexEnabled(indexRoot, workspace)).toBe(false);
  });
});

describe("默认关闭下的工具门禁（不创建引擎、不打开 SQLite）", () => {
  it("search_symbols 返回 context_tool_index_disabled，且不产生引擎与索引库", async () => {
    const memoryRoot = await makeTempDir("zcode-idx-gate-mem-");
    const workspace = await makeTempDir("zcode-idx-gate-ws-");
    await writeFile(join(workspace, "alpha.ts"), "export function alphaGuard() {}\n", "utf-8");

    const context = createToolContext(workspace, memoryRoot);
    const result = await searchSymbolsHandler({ query: "alphaGuard" }, context);

    expect(isToolHandlerFailureValue(result)).toBe(true);
    const message = isToolHandlerFailureValue(result) ? result.message : "";
    expect(message).toContain("context_tool_index_disabled");
    // 提示必须可执行：去哪开 + 现在用什么。
    expect(message).toContain("Settings → Context Engine");
    expect(message).toContain("Grep");

    // 关键门禁：一次未启用的工具调用不能留下引擎，也不能落库。
    expect(peekContextEngine(workspace)).toBeUndefined();
    expect(
      existsSync(join(cliIndexRoot(memoryRoot), resolveWorkspaceIndexKey(workspace))),
    ).toBe(false);
  });

  it("getContextEngine 抛类型化错误，错误里带 code=index_disabled", () => {
    const memoryRoot = "C:\\zcode-idx-not-enabled";
    const workspace = "C:\\zcode-idx-not-enabled\\repo";
    expect(() => getContextEngine({ workspaceRoot: workspace, memoryRoot })).toThrow(
      ContextIndexDisabledError,
    );
    try {
      getContextEngine({ workspaceRoot: workspace, memoryRoot });
    } catch (error) {
      expect((error as { code?: string }).code).toBe("index_disabled");
    }
  });

  it("显式启用后引擎才可用，关闭后立刻再次拒绝", async () => {
    const memoryRoot = await makeTempDir("zcode-idx-toggle-mem-");
    const workspace = await makeTempDir("zcode-idx-toggle-ws-");
    await writeFile(join(workspace, "beta.ts"), "export const betaMarker = 1;\n", "utf-8");

    const context = createToolContext(workspace, memoryRoot);
    await setContextIndexEnabledForWorkspace(context, true);

    const engine = getContextEngine(context);
    expect(engine).toBeDefined();
    expect(peekContextEngine(workspace)).toBe(engine);

    await setContextIndexEnabledForWorkspace(context, false);
    expect(() => getContextEngine(context)).toThrow(ContextIndexDisabledError);
  });
});
