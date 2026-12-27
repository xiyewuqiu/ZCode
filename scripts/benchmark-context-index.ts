import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createContextEngine,
  type ContextIndexStatus,
  type ContextQueryResult,
} from "../packages/context-engine/src/index.js";

// 每轮冷启动的是索引，不是操作系统页缓存。规模要跨过批写器的首个进度检查点。
const FILE_COUNT = 2_000;
const ROUNDS = 20;
const BUILD_TIMEOUT_MS = 120_000;
const MAX_FILE_BYTES = 1_024;
const OUTPUT = fileURLToPath(new URL("../out/context-index-v3.json", import.meta.url));
const changedFile = "unit0.ts";
const probe = "unit1";
const replacement = "afterSingleFileUpdate";

type BenchmarkSample = {
  coldMs: number;
  partialQueryMs: number;
  incrementalMs: number;
  partialFileCount: number;
};

function source(name: string, value: number) {
  return `export function ${name}() { return ${value}; }\n`;
}

async function prepareWorkspace(workspacePath: string) {
  await mkdir(workspacePath);
  const batchSize = 32;
  for (let i = 0; i < FILE_COUNT; i += batchSize) {
    const count = Math.min(batchSize, FILE_COUNT - i);
    // 失败也等同批写入全部退出，避免 finally 清盘后仍有在途写文件。
    const writes = await Promise.allSettled(Array.from({ length: count }, (_, j) => {
      const n = i + j;
      return writeFile(join(workspacePath, `unit${n}.ts`), source(`unit${n}`, n));
    }));
    for (const result of writes) if (result.status === "rejected") throw result.reason;
  }
}

async function measure<T>(operation: () => Promise<T>) {
  const start = performance.now();
  const value = await operation();
  return { ms: performance.now() - start, value };
}

function partial(status: ContextIndexStatus) {
  return status.indexState === "building" && status.indexing && !status.ready && status.lastIndexedAt === null &&
    status.fileCount > 0 && status.fileCount < FILE_COUNT && (status.chunkCount ?? 0) > 0 && status.symbolCount > 0;
}

function requireComplete(status: ContextIndexStatus, stage: string) {
  if (status.indexState !== "idle" || status.indexing || !status.ready || !status.lastIndexedAt ||
      status.fileCount !== FILE_COUNT || (status.chunkCount ?? 0) < FILE_COUNT ||
      status.symbolCount < FILE_COUNT || status.failedFileCount !== 0 || status.degradedFileCount !== 0 ||
      status.truncated !== false || status.lastError) {
    throw new Error(`${stage}: incomplete benchmark index: ${JSON.stringify(status)}`);
  }
}

function requireSymbol(result: ContextQueryResult, filePath: string, symbol: string) {
  // 路径、文本和模糊命中都不能证明符号表已经提交。
  if (result.indexMiss || !result.items.some((item) =>
    item.filePath === filePath && item.symbolName === symbol && item.kind === "function" &&
    item.matchReasons?.includes("symbol_exact") && item.snippet.includes(`function ${symbol}()`),
  )) {
    throw new Error(`Missing indexed symbol ${symbol} in ${filePath}`);
  }
}

async function sample(workspacePath: string, cacheDir: string): Promise<BenchmarkSample> {
  const changedPath = join(workspacePath, changedFile);
  await writeFile(changedPath, source("unit0", 0));
  const events = new EventEmitter();
  const engine = createContextEngine({
    cacheDir,
    maxFiles: FILE_COUNT,
    maxFileBytes: MAX_FILE_BYTES,
    onDidUpdateStatus: () => events.emit("status"),
  });
  try {
    // 首查本身负责触发建库。不能先 getStatus/refresh 预热，也不把状态读取、断言计入查询。
    const query = () => engine.queryContext({ workspacePath, query: probe });
    const cold = await measure(query);
    const first = engine.getStatus(workspacePath);
    if (first.lastError) throw new Error(first.lastError);
    if (first.ready || !first.indexing || first.indexState !== "building" || first.lastIndexedAt !== null ||
        first.fileCount !== 0 || first.chunkCount !== 0 || first.symbolCount !== 0 ||
        cold.value.total !== 0 || cold.value.items.length !== 0) {
      throw new Error("First query did not return on a cold index before the first commit");
    }

    const signal = AbortSignal.timeout(BUILD_TIMEOUT_MS);
    let partialQueryMs: number | undefined;
    let partialFileCount = 0;
    // 状态事件只负责唤醒；每次 await 后重读快照，避免漏掉查询期间已经发出的完成通知。
    for (;;) {
      signal.throwIfAborted();
      const status = engine.getStatus(workspacePath);
      if (status.lastError) throw new Error(status.lastError);
      if (status.indexState !== "building") {
        requireComplete(status, "full build");
        break;
      }
      if (partialQueryMs === undefined && partial(status)) {
        const during = await measure(query);
        const end = engine.getStatus(workspacePath);
        if (end.lastError) throw new Error(end.lastError);
        if (!partial(end)) throw new Error("Query waited past the partial index window");
        requireSymbol(during.value, `${probe}.ts`, probe);
        partialFileCount = status.fileCount;
        partialQueryMs = during.ms;
        continue;
      }
      await once(events, "status", { signal });
    }
    if (partialQueryMs === undefined) throw new Error("Missed the partial index window");

    // 先验证旧定义，再改盘。计时只包住一次增量调用，不能用后续查询补建来冒充增量提交。
    const symbols = (name: string) => engine.queryContext({ workspacePath, mode: "symbol", query: name });
    requireSymbol(await symbols("unit0"), changedFile, "unit0");
    await writeFile(changedPath, source(replacement, 42));
    const incremental = await measure(() => engine.applyFileChanges(workspacePath, [changedFile]));
    requireComplete(engine.getStatus(workspacePath), "single-file update");
    requireSymbol(await symbols(replacement), changedFile, replacement);
    const old = await engine.traceReferences({ workspacePath, symbol: "unit0" });
    if (old.definitions.length) throw new Error("Single-file update retained the previous symbol");
    return { coldMs: cold.ms, partialQueryMs, incrementalMs: incremental.ms, partialFileCount };
  } finally {
    await engine.dispose();
  }
}

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { p50: rank(0.5), p95: rank(0.95) };
}

async function main() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "zcode-index-bench-"));
  const workspacePath = join(root, "workspace");
  const samples: BenchmarkSample[] = [];
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    // TMPDIR 可能在真实仓库里；禁止历史索引向上发现用户项目。直接调用内核，不读写 Host 开关。
    process.env.GIT_CEILING_DIRECTORIES = root;
    await prepareWorkspace(workspacePath);
    for (let i = 0; i < ROUNDS; i++) {
      const cacheDir = await mkdtemp(join(root, "cache-"));
      try {
        samples.push(await sample(workspacePath, cacheDir));
      } catch (error) {
        throw new Error(`Index benchmark round ${i + 1} failed`, { cause: error });
      } finally {
        // sample 已排空引擎、关闭 SQLite，才允许删除本轮独占目录（含 WAL/SHM）。
        await rm(cacheDir, { recursive: true, force: true });
      }
    }
    if (samples.length !== ROUNDS) {
      throw new Error(`Benchmark produced ${samples.length} of ${ROUNDS} successful rounds`);
    }
  } finally {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    await rm(root, { recursive: true, force: true });
  }
  const report = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    fileCount: FILE_COUNT,
    maxFiles: FILE_COUNT,
    maxFileBytes: MAX_FILE_BYTES,
    rounds: samples.length,
    query: probe,
    coldMs: percentiles(samples.map((s) => s.coldMs)),
    partialQueryMs: percentiles(samples.map((s) => s.partialQueryMs)),
    incrementalMs: percentiles(samples.map((s) => s.incrementalMs)),
    samples,
  };
  await mkdir(dirname(OUTPUT), { recursive: true });
  const staging = await mkdtemp(join(dirname(OUTPUT), ".context-index-"));
  try {
    const temp = join(staging, "report.json");
    await writeFile(temp, `${JSON.stringify(report, null, 2)}\n`);
    await rename(temp, OUTPUT);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  process.stdout.write(`${OUTPUT}\n`);
}

await main();
