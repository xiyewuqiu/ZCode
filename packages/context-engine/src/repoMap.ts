import { yieldToEventLoop } from "./async.js";
import type { ContextEngineLogger, RepoMapInput, RepoMapResult } from "./contract.js";
import { dirnamePosix, toWorkspaceRelative } from "./paths.js";
import { readGraphAdjacencyForPageRank } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";

const PAGE_RANK_DAMPING = 0.85;
const PAGE_RANK_ITERATIONS = 24;
const PAGE_RANK_WORK_PER_YIELD = 65_536;
const FILES_PER_PAGE = 1_024;
const SYMBOL_READS_PER_YIELD = 128;
const EDGE_CHUNK_SHIFT = 12;
const EDGE_CHUNK_SIZE = 1 << EDGE_CHUNK_SHIFT;
const EDGE_CHUNK_MASK = EDGE_CHUNK_SIZE - 1;
const MAX_SYMBOLS_PER_FILE_MAP = 16;
const MAX_METHODS_PER_FILE_MAP = 5;
const MAX_MAP_LINE_CHARS = 160;
const CHARS_PER_TOKEN = 4;
const MIN_SYMBOL_CHARS = "  x (1-1)\n".length;
const FILE_FOCUS = 2;
const DIRECTORY_FOCUS = 1;

async function yieldMap(signal?: AbortSignal): Promise<void> {
  await yieldToEventLoop();
  signal?.throwIfAborted();
}

/** 全图个性化 PageRank；预算只约束最终展示，不裁掉参与传播的文件和边。 */
export async function buildRepoMapFromStore(
  store: ContextSqliteStore,
  input: RepoMapInput,
  _logger: ContextEngineLogger,
  signal?: AbortSignal,
): Promise<RepoMapResult> {
  signal?.throwIfAborted();
  // 工具层各自有默认值和下限；内核不能把调用方显式给的小预算抬到 100 token。
  const tokens = Math.min(200_000, Math.floor(Number.isFinite(input.budgetTokens) ? input.budgetTokens : 1_500));
  const budget = tokens * CHARS_PER_TOKEN;
  const empty = { text: "", fileCount: 0, symbolCount: 0 };
  if (budget < MIN_SYMBOL_CHARS + 2) return empty;

  // 路径索引足够建图。不要为小预算先逐文件探测符号表，也不能删掉会传播权重的无符号文件。
  const paths: string[] = [];
  const pathToIndex = new Map<string, number>();
  let minBlock = Infinity;
  const files = store.db.prepare("SELECT file_path FROM files WHERE file_path > ? ORDER BY file_path LIMIT ?");
  for (;;) {
    const page = files.all(paths.at(-1) ?? "", FILES_PER_PAGE);
    for (const row of page) {
      const path = row.file_path as string;
      minBlock = Math.min(minBlock, path.length + 1 + MIN_SYMBOL_CHARS);
      pathToIndex.set(path, paths.length);
      paths.push(path);
    }
    if (page.length < FILES_PER_PAGE) break;
    await yieldMap(signal);
  }
  if (minBlock > budget) return empty;

  const { personalization, focus } = await buildPersonalization(paths, pathToIndex, input, signal);
  const ranks = await weightedPageRank(store, paths, pathToIndex, personalization, signal);
  signal?.throwIfAborted();
  return renderMap(store, paths, ranks, focus, budget, minBlock, signal);
}

async function buildPersonalization(
  paths: readonly string[],
  pathToIndex: ReadonlyMap<string, number>,
  input: RepoMapInput,
  signal?: AbortSignal,
): Promise<{ personalization: Float64Array; focus: Uint8Array }> {
  const focus = new Uint8Array(paths.length);
  const personalization = new Float64Array(paths.length);
  if (!input.focusFiles?.length) {
    personalization.fill(1 / paths.length);
    return { personalization, focus };
  }
  const directories = new Set<string>();
  const siblings = new Set<string>();
  for (const file of input.focusFiles) {
    const rel = toWorkspaceRelative(input.workspacePath, file);
    if (!rel) continue;
    const index = pathToIndex.get(rel);
    if (index === undefined) {
      directories.add(rel);
    } else {
      focus[index] = FILE_FOCUS;
      const dir = dirnamePosix(rel);
      if (dir !== ".") siblings.add(dir);
    }
  }

  let total = 0;
  for (let i = 0; i < paths.length; i += 1) {
    if (i && i % FILES_PER_PAGE === 0) await yieldMap(signal);
    const dir = dirnamePosix(paths[i]!);
    // 目录按完整路径段匹配，src/ui 不应命中 src/ui-kit，也不应只提升 src 下的兄弟文件。
    if (directories.size && !focus[i]) {
      for (let parent = dir; parent !== "."; parent = dirnamePosix(parent)) {
        if (directories.has(parent)) {
          focus[i] = DIRECTORY_FOCUS;
          break;
        }
      }
    }
    const weight = focus[i] ? 8 : siblings.has(dir) ? 2.5 : 0.25;
    personalization[i] = weight;
    total += weight;
  }
  for (let i = 0; i < paths.length; i += 1) {
    if (i && i % PAGE_RANK_WORK_PER_YIELD === 0) await yieldMap(signal);
    personalization[i] = personalization[i]! / total;
  }
  return { personalization, focus };
}

async function weightedPageRank(
  store: ContextSqliteStore,
  paths: readonly string[],
  pathToIndex: Map<string, number>,
  personalization: Float64Array,
  signal?: AbortSignal,
): Promise<Float64Array> {
  signal?.throwIfAborted();
  const size = paths.length;
  const offsets = new Uint32Array(size + 1);
  const totals = new Float64Array(size);
  const targetChunks: Uint32Array[] = [];
  const weightChunks: Float64Array[] = [];
  let edgeCount = 0;
  // 同一源文件可以跨多页。借用下一轮分数数组累加整数权重，按目标文件下标顺序
  // 只做一次浮点转换和求和，避免写入顺序或分页位置改变同分排名。
  let next = new Float64Array(size);
  const targets: number[] = [];
  let source = -1;
  const flushSource = (): void => {
    if (!targets.length) return;
    targets.sort((a, b) => a - b);
    offsets[source + 1] = targets.length;
    let sum = 0;
    for (const target of targets) {
      const weight = next[target]! / 10;
      next[target] = 0;
      sum += weight;
      const chunk = edgeCount >>> EDGE_CHUNK_SHIFT;
      if (chunk === targetChunks.length) {
        targetChunks.push(new Uint32Array(EDGE_CHUNK_SIZE));
        weightChunks.push(new Float64Array(EDGE_CHUNK_SIZE));
      }
      targetChunks[chunk]![edgeCount & EDGE_CHUNK_MASK] = target;
      weightChunks[chunk]![edgeCount & EDGE_CHUNK_MASK] = weight;
      edgeCount += 1;
    }
    totals[source] = sum;
    targets.length = 0;
  };
  for (const page of readGraphAdjacencyForPageRank(store, paths)) {
    for (const edge of page) {
      if (edge.targetFile === null || edge.targetFile === edge.sourceFile) continue;
      const from = pathToIndex.get(edge.sourceFile);
      const target = pathToIndex.get(edge.targetFile);
      if (from === undefined || target === undefined) continue;
      if (source !== from) {
        flushSource();
        source = from;
      }
      if (!next[target]) targets.push(target);
      next[target] = next[target]! + edge.weightUnits;
    }
    await yieldMap(signal);
  }
  flushSource();
  pathToIndex.clear();
  if (!edgeCount) return personalization;
  for (let i = 0; i < size; i += 1) {
    if (i && i % PAGE_RANK_WORK_PER_YIELD === 0) await yieldMap(signal);
    offsets[i + 1] = offsets[i + 1]! + offsets[i]!;
  }

  let rank = personalization.slice();
  let work = 0;
  for (let iter = 0; iter < PAGE_RANK_ITERATIONS; iter += 1) {
    next.fill(0);
    let dangling = 0;
    for (let i = 0; i < size; i += 1) {
      const value = rank[i]!;
      const sum = totals[i]!;
      const end = offsets[i + 1]!;
      if (!sum) {
        dangling += value;
      } else {
        for (let j = offsets[i]!; j < end; j += 1) {
          const chunk = j >>> EDGE_CHUNK_SHIFT;
          const offset = j & EDGE_CHUNK_MASK;
          const target = targetChunks[chunk]![offset]!;
          next[target] = next[target]! + (value * weightChunks[chunk]![offset]!) / sum;
          // 单个枢纽也能耗尽一批，不能等整行邻接表传播完再检查工作量。
          if (++work >= PAGE_RANK_WORK_PER_YIELD) {
            work = 0;
            await yieldMap(signal);
          }
        }
      }
      if (++work >= PAGE_RANK_WORK_PER_YIELD) {
        work = 0;
        await yieldMap(signal);
      }
    }

    let delta = 0;
    for (let i = 0; i < size; i += 1) {
      const base = personalization[i]!;
      const value =
        (1 - PAGE_RANK_DAMPING) * base + PAGE_RANK_DAMPING * (next[i]! + dangling * base);
      delta += Math.abs(value - rank[i]!);
      next[i] = value;
      if (++work >= PAGE_RANK_WORK_PER_YIELD) {
        work = 0;
        await yieldMap(signal);
      }
    }
    const tmp = rank;
    rank = next;
    next = tmp;
    if (delta < 1e-6) break;
  }
  return rank;
}

interface MapSymbol {
  signature: string;
  startLine: number;
  endLine: number;
  member: number;
}

function formatSymbolLine(symbol: MapSymbol): string {
  const suffix = ` (${symbol.startLine}-${symbol.endLine})`;
  const room = Math.max(1, MAX_MAP_LINE_CHARS - 2 - suffix.length);
  const signature = symbol.signature.length > room
    ? `${symbol.signature.slice(0, Math.max(0, room - 3))}...`
    : symbol.signature;
  return `  ${signature}${suffix}\n`;
}

// 只消费预算需要的排名前缀。原地建堆是线性工作，遇到空文件或超预算文件仍可继续
// 补位，不依赖预估的 top-k。下标沿用 SQLite 的二进制路径顺序，作为最终同分键。
async function rankFiles(
  store: ContextSqliteStore,
  paths: readonly string[],
  ranks: Float64Array,
  focus: Uint8Array,
  budget: number,
  signal?: AbortSignal,
) {
  const heap = new Uint32Array(paths.length);
  let size = 0;
  let priorityCount = 0;
  // 只有焦点层需要提前计算均分预算的分母；普通文件直到被选中才访问其符号。
  const hasSymbols = store.db.prepare(
    "SELECT 1 FROM symbols WHERE file_path = ? AND kind NOT IN ('import', 'export') LIMIT 1",
  );
  let probes = 0;
  for (let i = 0; i < paths.length; i += 1) {
    if (i && i % PAGE_RANK_WORK_PER_YIELD === 0) await yieldMap(signal);
    const path = paths[i]!;
    if (path.length + 1 + MIN_SYMBOL_CHARS > budget) continue;
    if (focus[i]) {
      if (probes && probes % SYMBOL_READS_PER_YIELD === 0) await yieldMap(signal);
      probes += 1;
      if (!hasSymbols.get(path)) continue;
      priorityCount += 1;
    }
    heap[size++] = i;
  }
  const before = (a: number, b: number) => (focus[b]! - focus[a]! || ranks[b]! - ranks[a]! || a - b) < 0;
  const siftDown = (root: number): void => {
    const value = heap[root]!;
    for (let child = root * 2 + 1; child < size; child = root * 2 + 1) {
      if (child + 1 < size && before(heap[child + 1]!, heap[child]!)) child += 1;
      if (!before(heap[child]!, value)) break;
      heap[root] = heap[child]!;
      root = child;
    }
    heap[root] = value;
  };
  for (let i = Math.floor(size / 2) - 1; i >= 0; i -= 1) {
    if (i && i % PAGE_RANK_WORK_PER_YIELD === 0) await yieldMap(signal);
    siftDown(i);
  }
  const take = (): number | undefined => {
    if (!size) return undefined;
    const index = heap[0]!;
    heap[0] = heap[--size]!;
    if (size) siftDown(0);
    return index;
  };
  return { priorityCount, take };
}

async function renderMap(
  store: ContextSqliteStore,
  paths: readonly string[],
  ranks: Float64Array,
  focus: Uint8Array,
  budget: number,
  minBlock: number,
  signal?: AbortSignal,
): Promise<RepoMapResult> {
  const { priorityCount, take } = await rankFiles(store, paths, ranks, focus, budget, signal);
  signal?.throwIfAborted();
  // 复用同一条按文件索引查找的语句。先选导出声明、类型、函数，再补至多五个成员；
  // LIMIT 前补全排序键，同一行多个声明也不依赖插入顺序。
  const symbols = store.db.prepare(
    `SELECT substr(COALESCE(NULLIF(signature, ''), name), 1, ?) AS signature,
            start_line AS startLine, end_line AS endLine, COALESCE(container_name, '') != '' AS member
     FROM symbols WHERE file_path = ? AND kind NOT IN ('import', 'export')
     ORDER BY member,
              CASE WHEN COALESCE(container_name, '') != '' THEN 0 ELSE
                (1 - exported) * 10 + CASE WHEN kind IN ('class','interface','type','enum') THEN 0
                  WHEN kind = 'function' THEN 1 WHEN kind = 'variable' THEN 3 ELSE 2 END END,
              start_line, end_line, name, kind, id LIMIT ?`,
  );
  const blocks: string[] = [];
  let remaining = budget;
  let symbolCount = 0;
  // 焦点已排在最前，跳过的文件也要从分母扣掉，否则未用掉的份额永远无法回收。
  let reads = 0;
  for (let i = 0; remaining >= minBlock; i += 1) {
    const index = take();
    if (index === undefined) break;
    if (reads >= SYMBOL_READS_PER_YIELD || (i && i % FILES_PER_PAGE === 0)) {
      await yieldMap(signal);
      reads = 0;
    }
    const path = paths[index]!;
    if (path.length + 1 + MIN_SYMBOL_CHARS > remaining) continue;
    const header = `${path}\n`;
    reads += 1;
    const rows = symbols.all(MAX_MAP_LINE_CHARS, path, MAX_SYMBOLS_PER_FILE_MAP) as unknown as MapSymbol[];
    const lines: Array<{ start: number; text: string }> = [];
    let members = 0;
    const fileBudget = i < priorityCount ? Math.floor(remaining / (priorityCount - i)) : remaining;
    let used = header.length;
    for (const row of rows) {
      if (row.member && members >= MAX_METHODS_PER_FILE_MAP) break;
      const text = formatSymbolLine(row);
      // 大目录均分后常常连一行都放不下。首行只受全局硬预算约束，后续行才按份额分配。
      if (used + text.length > (lines.length ? fileBudget : remaining)) continue;
      lines.push({ start: row.startLine, text });
      used += text.length;
      if (row.member) members += 1;
    }
    if (!lines.length) continue;
    remaining -= used;
    symbolCount += lines.length;
    lines.sort((a, b) => a.start - b.start || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    blocks.push(header + lines.map((line) => line.text).join(""));
  }
  return { text: blocks.join(""), fileCount: blocks.length, symbolCount };
}
