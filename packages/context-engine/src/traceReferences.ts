import { lstat, open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { yieldToEventLoop } from "./async.js";
import type {
  ContextQueryItem,
  ContextSymbol,
  ContextTraceCallSite,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
} from "./contract.js";
import { toWorkspaceRelative } from "./paths.js";
import { queryReferenceEdges, queryTrigramChunks } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import { normalizeIdentifier } from "./tokenizer.js";

const MAX_LINE_CHARS = 400;
const MAX_TOTAL_SITES = 50;
const MAX_DEFINITIONS = 8;
const MAX_SNIPPET_CHARS = 1_200;
const MAX_TRIGRAM_CHUNKS = 40;
const LEXICAL_CHUNKS_PER_YIELD = 8;
// 引擎的 limit 是返回位置数，不是文件数。保留有界候选窗口，给失效位置留出补位空间。
const MAX_SITE_CANDIDATES = MAX_TOTAL_SITES * 2;
// 同一源码位置最多保留一条结果；AST 优先级由 call → jsx → type_ref → lexical 固定决定。
const AST_KINDS_PER_SITE = 3;
const DEFAULT_MAX_FILE_BYTES = 1_572_864;

type Candidate = Omit<ContextTraceCallSite, "text">;
// null 表示本行没有词法命中（多行 AST 起点仍可能有效），不能与已证实的其他容器混用。
type MatchReference = (text: string) => number | null | "other-container";
type Definition = Pick<
  ContextSymbol,
  "filePath" | "name" | "kind" | "startLine" | "endLine" | "signature"
> & { containerName: string | null };

interface SourceFile {
  size: number;
  mtime_ms: number;
}

interface LexicalChunk {
  file_path: string;
  start_line: number;
  symbol_name: string | null;
  content: string;
}

interface DefinitionLookupResult {
  definitions: ContextQueryItem[];
  moreDefinitions: boolean;
  /** 限定名只接收匹配容器或命名空间导出的目标文件；null 表示未限定。 */
  targetFiles: ReadonlySet<string> | null;
}

export async function traceReferencesFromStore(
  store: ContextSqliteStore,
  input: ContextTraceReferencesInput,
  signal?: AbortSignal,
): Promise<ContextTraceReferencesResult> {
  signal?.throwIfAborted();
  const parts = input.symbol.trim().split(/[.:#]+/u).filter(Boolean);
  const baseName = parts.at(-1);
  if (!baseName || /[\0\r\n]/u.test(baseName)) {
    return { symbol: input.symbol, definitions: [], callSites: [], filesScanned: 0, truncated: false };
  }
  const requested = Number.isFinite(input.limit) ? Math.floor(input.limit!) : 24;
  const limit = Math.max(1, Math.min(MAX_TOTAL_SITES, requested));
  const focus = input.filePath ? toWorkspaceRelative(input.workspacePath, input.filePath) : null;
  // 无效的定义路径不能悄悄退化为全仓同名查询。
  if (input.filePath && !focus) throw new RangeError("trace_references: filePath must be inside the workspace");
  const container = parts.at(-2) ?? null;
  const { definitions, moreDefinitions, targetFiles } = readDefinitions(store, baseName, container, focus);
  const { candidates, moreEdges } = readAstCandidates(store, baseName, focus, targetFiles);
  const match = createReferenceMatcher(store, baseName, container);
  const scanned = new Set<string>();
  const ast = await readCallSites(store, input.workspacePath, candidates, match, limit, scanned, signal);
  signal?.throwIfAborted();
  const { callSites } = ast;
  let truncated = moreDefinitions || moreEdges || ast.truncated;

  // 失效的 AST 行只参与去重，不占词法补位名额。恰好填满且没有截断证据时，再探一条
  // 独立的词法命中；不能只凭“正好达到 limit”推断是否还有结果。
  if (callSites.length < limit || !truncated) {
    const lexical = new Map<string, Candidate>();
    const remaining = limit - callSites.length;
    const moreLexical = await appendLexicalCandidates(
      store, baseName, focus, targetFiles, match, candidates, lexical,
      remaining ? MAX_SITE_CANDIDATES - callSites.length : 0, signal,
    );
    signal?.throwIfAborted();
    const extra = await readCallSites(store, input.workspacePath, lexical, match, remaining, scanned, signal);
    signal?.throwIfAborted();
    callSites.push(...extra.callSites);
    truncated ||= moreLexical || extra.truncated;
  }

  return { symbol: input.symbol, definitions, callSites, filesScanned: scanned.size, truncated };
}

function readAstCandidates(
  store: ContextSqliteStore,
  name: string,
  focus: string | null,
  targetFiles: ReadonlySet<string> | null,
): { candidates: Map<string, Candidate>; moreEdges: boolean } {
  const candidates = new Map<string, Candidate>();
  const unresolved = new Map<string, Candidate>();
  const edgeLimit = MAX_SITE_CANDIDATES * AST_KINDS_PER_SITE;
  // 所有目标共用一个按定义优先级排序的窗口。提取器按 kind + 名称 + 行去重，
  // 每个位置最多三种 AST 边；额外一条仅用于判断截断，不挤占失效位置的补位空间。
  const edges = queryReferenceEdges(store, name, edgeLimit + 1, focus, targetFiles);
  let moreEdges = edges.length > edgeLimit;
  for (let i = 0; i < edges.length && i < edgeLimit; i += 1) {
    const edge = edges[i]!;
    const bucket = (focus || targetFiles) && !edge.targetFile ? unresolved : candidates;
    const key = `${edge.sourceFile}:${edge.line}`;
    const previous = bucket.get(key);
    if (!previous && bucket.size >= MAX_SITE_CANDIDATES) {
      moreEdges = true;
      break;
    }
    const candidate: Candidate = {
      filePath: edge.sourceFile,
      line: edge.line,
      kind: edge.kind,
      ...(edge.sourceSymbol ? { callerSymbol: edge.sourceSymbol } : {}),
    };
    if (!previous || compareCandidates(candidate, previous) < 0) bucket.set(key, candidate);
  }
  for (const [key, candidate] of unresolved) {
    if (candidates.has(key)) continue;
    if (candidates.size >= MAX_SITE_CANDIDATES) {
      moreEdges = true;
      break;
    }
    candidates.set(key, candidate);
  }
  return { candidates, moreEdges };
}

function createReferenceMatcher(
  store: ContextSqliteStore,
  name: string,
  container: string | null,
): MatchReference {
  // JS 的 \b 不识别中文和 $ 标识符，还会把 foo 当成 $foo 的独立引用。
  const identifier = "[\\p{ID_Continue}$\\u200C\\u200D]";
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (!container) {
    const word = new RegExp(`(?<!${identifier})${escaped}(?!${identifier})`, "u");
    return (text) => word.exec(text)?.index ?? null;
  }

  // AST 只存成员名和目标文件，同文件的 A.run 与 B.run 仅靠 target_file 无法分辨。
  // 只有显式接收者确实声明了同名成员才排除；不猜测实例变量类型，同一行可有多次调用。
  const member = new RegExp(
    `(?<!${identifier})(?:(${identifier}+)\\s*(?:\\?\\.|\\.|::|#)\\s*)?${escaped}(?!${identifier})`, "gu",
  );
  const declared = store.db.prepare(
    `SELECT 1 FROM symbols WHERE name = ? AND container_name = ? AND kind NOT IN ('import', 'export') LIMIT 1`,
  );
  return (text) => {
    let foreign = false;
    for (const hit of text.matchAll(member)) {
      const receiver = hit[1];
      if (!receiver || receiver === container || !declared.get(name, receiver)) {
        return hit.index + hit[0].length - name.length;
      }
      foreign = true;
    }
    return foreign ? "other-container" : null;
  };
}

function candidatePriority(kind: Candidate["kind"]): number {
  switch (kind) {
    case "call": return 0;
    case "jsx": return 1;
    case "type_ref": return 2;
    case "lexical": return 3;
    default: return 4;
  }
}

function compareCandidates(left: Candidate, right: Candidate): number {
  return candidatePriority(left.kind) - candidatePriority(right.kind) ||
    compareText(left.callerSymbol ?? "", right.callerSymbol ?? "");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readDefinitions(
  store: ContextSqliteStore,
  name: string,
  container: string | null,
  focus: string | null,
): DefinitionLookupResult {
  // 追溯不是模糊搜索。LIKE '%name%' 不仅扫整张符号表，还会把较长名称的定义误报为当前符号。
  // 先在指定容器内完成精确和归一化查找。命名空间导出可以没有容器，
  // 但不能因为 A.run 没查到，就把另一个容器 B.run 的定义和已绑定调用都交给 A。
  const lookup = (
    column: "name" | "norm_name",
    value: string,
    containerFilter: string | null,
  ): Definition[] => {
    const containerClause = containerFilter === null
      ? ""
      : " AND COALESCE(container_name, '') = ?";
    const rows = store.db.prepare(
      `SELECT file_path AS filePath, name, kind, start_line AS startLine, end_line AS endLine,
              container_name AS containerName, signature
       FROM symbols WHERE ${column} = ? AND kind NOT IN ('import', 'export')${containerClause}
       ORDER BY (file_path = ?) DESC, exported DESC, file_path, start_line, end_line, name, kind, id LIMIT ?`,
    ).all(
      ...(containerFilter === null
        ? [value, focus, MAX_DEFINITIONS + 1]
        : [value, containerFilter, focus, MAX_DEFINITIONS + 1]),
    ) as unknown as Definition[];
    return rows;
  };
  const norm = normalizeIdentifier(name);
  const lookupName = (scope: string | null): Definition[] => {
    const exact = lookup("name", name, scope);
    return exact.length || !norm ? exact : lookup("norm_name", norm, scope);
  };
  let rows = lookupName(container);
  if (container !== null && !rows.length) rows = lookupName("");

  // 长函数可能横跨许多块，定义只需要声明行所在块的有界摘录。
  const snippet = store.db.prepare(
    `SELECT substr(content, 1, ?) AS text FROM chunks
     WHERE file_path = ? AND start_line <= ? AND end_line >= ? ORDER BY chunk_index, id LIMIT 1`,
  );
  const definitions = rows.slice(0, MAX_DEFINITIONS).map((sym) => {
    const row = snippet.get(MAX_SNIPPET_CHARS, sym.filePath, sym.startLine, sym.startLine);
    return {
      filePath: sym.filePath,
      symbolName: sym.containerName ? `${sym.containerName}.${sym.name}` : sym.name,
      kind: sym.kind,
      startLine: sym.startLine,
      endLine: sym.endLine,
      signature: sym.signature,
      snippet: (typeof row?.text === "string" ? row.text : sym.signature).slice(0, MAX_SNIPPET_CHARS),
      score: sym.filePath === focus ? 2 : 1,
    };
  });
  const targetFiles = container !== null
    ? new Set(rows.map((sym) => sym.filePath))
    : null;
  return {
    definitions,
    moreDefinitions: rows.length > MAX_DEFINITIONS,
    targetFiles,
  };
}

async function appendLexicalCandidates(
  store: ContextSqliteStore,
  name: string,
  focusFile: string | null,
  targetFiles: ReadonlySet<string> | null,
  match: MatchReference,
  ast: ReadonlyMap<string, Candidate>,
  candidates: Map<string, Candidate>,
  capacity: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const probe = `"${name.replaceAll('"', '""')}"`;
  const ids = queryTrigramChunks(store, probe, MAX_TRIGRAM_CHUNKS + 1, { focusFile });
  if (!ids.length) return false;
  // 按查询顺序一次只读一个块，IN (...) 没有顺序保证，也不必一次保留几十个大块。
  const chunk = store.db.prepare("SELECT file_path, start_line, symbol_name, content FROM chunks WHERE id = ?");
  const declarations = store.db.prepare(
    `SELECT start_line FROM symbols
     WHERE file_path = ? AND kind NOT IN ('import', 'export')
       AND (name = ? OR (? != '' AND norm_name = ?))`,
  );
  // 被 AST 排除的同名调用不能被 trigram 当作新证据加回来。按候选源文件查完整绑定，
  // 不能只记前面 LIMIT 窗口里的反例，否则排在窗口之外的误绑仍会漏进来。
  const bindings = focusFile || targetFiles ? store.db.prepare(
    `SELECT line, target_file FROM edges WHERE source_file = ? AND target_symbol = ?
       AND target_file IS NOT NULL AND kind != 'import'`,
  ) : null;
  const normalizedName = normalizeIdentifier(name);
  let previousPath: string | undefined;
  const excludedLines = new Set<number>();
  for (let i = 0; i < ids.length && i < MAX_TRIGRAM_CHUNKS; i += 1) {
    if (i && i % LEXICAL_CHUNKS_PER_YIELD === 0) {
      await yieldToEventLoop();
      signal?.throwIfAborted();
    }
    const row = chunk.get(ids[i]!) as LexicalChunk | undefined;
    if (!row) continue;
    const filePath = row.file_path;
    if (previousPath !== filePath) {
      // 归一化名称也要排除，避免用户用不同大小写查询时把定义自身当作引用。
      excludedLines.clear();
      for (const item of declarations.iterate(filePath, name, normalizedName, normalizedName)) {
        excludedLines.add(Number(item.start_line));
      }
      if (bindings) {
        for (const item of bindings.iterate(filePath, name)) {
          const target = item.target_file as string;
          if ((focusFile && target !== focusFile) || (targetFiles && !targetFiles.has(target))) {
            excludedLines.add(Number(item.line));
          }
        }
      }
      previousPath = filePath;
    }
    // 大切片不能先 split 出所有行；只为实际命中的位置创建去重键。
    let line = row.start_line;
    let start = 0;
    while (start < row.content.length) {
      const end = row.content.indexOf("\n", start);
      const text = row.content.slice(start, end < 0 ? undefined : end);
      if (!excludedLines.has(line) && text.includes(name)) {
        const key = `${filePath}:${line}`;
        if (!ast.has(key) && !candidates.has(key) && typeof match(text) === "number") {
          if (candidates.size >= capacity) return true;
          candidates.set(key, {
            filePath,
            line,
            kind: "lexical",
            ...(row.symbol_name ? { callerSymbol: row.symbol_name } : {}),
          });
        }
      }
      if (end < 0) break;
      start = end + 1;
      line += 1;
    }
  }
  return ids.length > MAX_TRIGRAM_CHUNKS;
}

async function readCallSites(
  store: ContextSqliteStore,
  workspace: string,
  candidates: ReadonlyMap<string, Candidate>,
  match: MatchReference,
  limit: number,
  scanned: Set<string>,
  signal?: AbortSignal,
): Promise<{ callSites: ContextTraceCallSite[]; truncated: boolean }> {
  if (!candidates.size) return { callSites: [], truncated: false };
  const wanted = new Map<string, Map<number, Candidate>>();
  for (const item of candidates.values()) {
    let lines = wanted.get(item.filePath);
    if (!lines) wanted.set(item.filePath, (lines = new Map()));
    lines.set(item.line, item);
  }
  const callSites: ContextTraceCallSite[] = [];
  const metadata = store.db.prepare("SELECT size, mtime_ms FROM files WHERE file_path = ?");
  const root = await realpath(workspace);
  signal?.throwIfAborted();
  const texts = new Map<string, Map<number, string | null> | null>();
  let excluded = 0;
  // 只读实际需要的文件，保持全局候选顺序。两轮可能命中同一文件的不同位置，
  // 用同一份文件集合计数，但不重复验证第一轮已经处理的行。
  for (const item of candidates.values()) {
    if (callSites.length >= limit) break;
    const path = item.filePath;
    if (!texts.has(path)) {
      if (!scanned.has(path) && scanned.size >= MAX_SITE_CANDIDATES) continue;
      if (toWorkspaceRelative(workspace, path) !== path) continue;
      const row = metadata.get(path);
      if (!row) continue;
      const file = { size: Number(row.size), mtime_ms: Number(row.mtime_ms) };
      const lines = await readSourceLines(root, path, wanted.get(path)!, file, match, signal);
      signal?.throwIfAborted();
      texts.set(path, lines);
      // 已被删除或跳过的文件没有实际扫描，不能挤掉后面的可读候选。
      if (lines) scanned.add(path);
    }
    const text = texts.get(path)?.get(item.line);
    if (text === null) excluded += 1;
    else if (text) callSites.push({ ...item, text });
  }
  // 证实属于其他容器的位置不是“漏掉的引用”；无法复核的过期候选则必须提示截断。
  return { callSites, truncated: candidates.size > callSites.length + excluded };
}

async function readSourceLines(
  root: string,
  filePath: string,
  wanted: ReadonlyMap<number, Candidate>,
  indexed: SourceFile,
  match: MatchReference,
  signal?: AbortSignal,
): Promise<Map<number, string | null> | null> {
  const texts = new Map<number, string | null>();
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const path = resolve(root, filePath);
    // lstat 只能检查末段；索引后父目录被替换成链接时，不能把另一份同名文件当成调用证据。
    if (!(await lstat(path)).isFile()) return null;
    signal?.throwIfAborted();
    const physicalPath = await realpath(path);
    signal?.throwIfAborted();
    if (toWorkspaceRelative(root, physicalPath) !== filePath) return null;
    handle = await open(physicalPath, "r");
    signal?.throwIfAborted();
    const stat = await handle.stat();
    signal?.throwIfAborted();
    // 在同一句柄上检查大小并限定读取范围，避免 stat 与打开之间替换文件绕过预算。
    if (!stat.isFile() || !stat.size || stat.size > Math.max(DEFAULT_MAX_FILE_BYTES, indexed.size)) {
      return null;
    }
    const changed = stat.size !== indexed.size || Math.abs(stat.mtimeMs - indexed.mtime_ms) >= 1;
    const lastLine = Math.max(...wanted.keys());
    const input = handle.createReadStream({ end: stat.size - 1, autoClose: false, signal });
    try {
      let number = 0;
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        signal?.throwIfAborted();
        number += 1;
        const item = wanted.get(number);
        if (item) {
          const text = line.trim();
          const position = match(text);
          // 多行成员调用的 AST 行号指向表达式起点，不一定含方法名；仅在源码变动或
          // 纯词法命中时要求这一行重新命中，避免把过期索引指向的无关源码当成引用。
          if (position === "other-container") {
            texts.set(number, null);
          } else if (text && (position !== null || (!changed && item.kind !== "lexical"))) {
            const clipped = clipCallSite(text, position ?? 0);
            // V8 的 substring 可能保留整条压缩源码行。只复制最终短摘录，避免结果挂住大文件。
            texts.set(number, line.length > MAX_LINE_CHARS ? Buffer.from(clipped, "utf16le").toString("utf16le") : clipped);
          }
        }
        if (number >= lastLine) break;
      }
    } finally {
      input.destroy();
    }
  } catch (error) {
    // 流的 AbortError 以及自定义取消原因都不能降级成候选失效。
    signal?.throwIfAborted();
    // 只有路径消失能按失效候选补位。权限、I/O 或未知异常说明查询失败，不能伪装成零命中。
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  } finally {
    await handle?.close();
  }
  return texts;
}

function clipCallSite(text: string, matchIndex: number): string {
  if (text.length <= MAX_LINE_CHARS) return text;
  // 长行从匹配附近截取，不能返回一个连被查符号都看不到的文件头。
  const width = MAX_LINE_CHARS - 3;
  if (matchIndex < width / 2) return `${text.slice(0, width)}...`;
  const start = Math.min(matchIndex - Math.floor(width / 3), text.length - width);
  if (start + width === text.length) return `...${text.slice(start)}`;
  return `...${text.slice(start, start + width - 3)}...`;
}
