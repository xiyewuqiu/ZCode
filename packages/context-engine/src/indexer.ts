import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  ContextEngine,
  ContextEngineLogger,
  ContextEngineOptions,
  ContextIndexStatus,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryResult,
  ContextSymbol,
  RepoMapInput,
  RepoMapResult,
  ContextLanguage,
} from "./contract.js";
import { mapLimit } from "./async.js";
import { cachedFileToIndexedFile, readIndexCache, writeIndexCache } from "./cache.js";
import { extractSymbols, type ExtractedSymbolDraft } from "./extract/index.js";
import { buildIndexData, type IndexData, type IndexedFile } from "./indexData.js";
import { LineageIndexer } from "./lineage/indexer.js";
import { scanWorkspace, type ScannedFile, type ScanResult } from "./scanner.js";
import { withSyntaxTree } from "./treeSitter.js";
import {
  countSourceTokens,
  normalizeIdentifier,
  selectFileTerms,
  tokenizeIdentifier,
} from "./tokenizer.js";
import { queryIndex } from "./query.js";
import { buildRepoMap } from "./repoMap.js";

const DEFAULT_MAX_FILES = 8_000;
const DEFAULT_MAX_FILE_BYTES = 1_048_576;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const MAX_CONCURRENCY = 16;

const NOOP_LOGGER: ContextEngineLogger = {
  debug: () => undefined,
  warn: () => undefined,
};

interface WorkspaceState {
  workspacePath: string;
  data: IndexData | null;
  ready: boolean;
  /** 缓存加载 promise；完成后置空。 */
  loading: Promise<void> | null;
  /** 正在执行的索引 promise，用于 single-flight。 */
  running: Promise<void> | null;
  lastIndexedAt: number | null;
  /** 缓存已加载但超过 TTL，查询可先用旧数据并后台刷新。 */
  stale: boolean;
  disposed: boolean;
}

/**
 * Context Engine 的索引实现。
 *
 * 生命周期约定：
 * - 构造不触碰文件系统；第一次 query/refresh 才在后台开始扫描。
 * - 有缓存时先加载缓存；缓存新鲜（TTL 内）不再扫描。
 * - 缓存过期时 query 先用旧数据返回，并后台增量刷新。
 * - 无缓存时 query 等待首轮索引完成，保证首次调用就有结果。
 */
export class ContextIndexer implements ContextEngine {
  private readonly cacheDir: string | null;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly concurrency: number;
  private readonly cacheTtlMs: number;
  private readonly extraIgnore: readonly string[];
  private readonly logger: ContextEngineLogger;
  private readonly lineage: LineageIndexer;
  private readonly states = new Map<string, WorkspaceState>();
  private disposed = false;

  constructor(options: ContextEngineOptions = {}) {
    this.cacheDir = options.cacheDir ? resolve(options.cacheDir) : null;
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_MAX_FILES));
    this.maxFileBytes = Math.max(1, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES));
    this.concurrency = Math.min(
      MAX_CONCURRENCY,
      Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)),
    );
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.extraIgnore = options.ignore ?? [];
    this.logger = options.logger ?? NOOP_LOGGER;
    this.lineage = new LineageIndexer(options);
  }

  async queryContext(input: ContextQueryInput): Promise<ContextQueryResult> {
    const state = await this.ensureState(input.workspacePath);
    if (!state.data || state.data.fileList.length === 0) {
      await this.runIndex(state);
    } else if (state.stale) {
      this.startBackgroundRefresh(state);
    }
    const data = state.data;
    if (!data) {
      return { items: [], total: 0 };
    }
    return queryIndex(data, input, {
      maxFileBytes: this.maxFileBytes,
      logger: this.logger,
    });
  }

  async getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult> {
    const state = await this.ensureState(input.workspacePath);
    if (!state.data || state.data.fileList.length === 0) {
      await this.runIndex(state);
    } else if (state.stale) {
      this.startBackgroundRefresh(state);
    }
    const data = state.data;
    if (!data) {
      return { text: "", fileCount: 0, symbolCount: 0 };
    }
    return buildRepoMap(data, input, this.logger);
  }

  getStatus(workspacePath: string): ContextIndexStatus {
    const state = this.states.get(resolve(workspacePath));
    const lineage = this.lineage.getStatus(workspacePath);
    return {
      workspacePath,
      ready: state?.ready ?? false,
      indexing: state ? state.loading !== null || state.running !== null : false,
      fileCount: state?.data?.fileList.length ?? 0,
      symbolCount: state?.data?.symbolList.length ?? 0,
      lastIndexedAt: state?.lastIndexedAt ?? null,
      lineageCommits: lineage.indexedCommits,
      lineageIndexing: lineage.indexing,
    };
  }

  getLineageStatus(workspacePath: string): { indexedCommits: number; indexing: boolean } {
    return this.lineage.getStatus(workspacePath);
  }

  async queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
    if (this.disposed) {
      return { items: [], total: 0, indexedCommits: 0 };
    }
    return this.lineage.queryLineage(input);
  }

  async refresh(workspacePath: string): Promise<void> {
    const state = await this.ensureState(workspacePath);
    // Git 历史是独立、可中止的后台工作：不阻塞代码索引，也不拖慢 refresh 返回。
    void this.lineage.refresh(state.workspacePath).catch((error) => {
      this.logger.debug("context-engine: lineage refresh failed", error);
    });
    await this.runIndex(state);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const state of this.states.values()) {
      state.disposed = true;
    }
    this.states.clear();
    await this.lineage.dispose();
  }

  private async ensureState(workspacePath: string): Promise<WorkspaceState> {
    if (this.disposed) {
      throw new Error("context engine is disposed");
    }
    const resolvedPath = resolve(workspacePath);
    const existing = this.states.get(resolvedPath);
    if (existing) {
      if (existing.loading) {
        await existing.loading;
      }
      return existing;
    }

    const state: WorkspaceState = {
      workspacePath: resolvedPath,
      data: null,
      ready: false,
      loading: null,
      running: null,
      lastIndexedAt: null,
      stale: false,
      disposed: false,
    };
    this.states.set(resolvedPath, state);

    const loading = this.loadWorkspace(state).finally(() => {
      state.loading = null;
    });
    state.loading = loading;
    await loading;
    return state;
  }

  private async loadWorkspace(state: WorkspaceState): Promise<void> {
    if (!this.cacheDir) {
      return;
    }
    try {
      const cache = await readIndexCache(this.cacheDir, state.workspacePath, this.logger);
      if (!cache || state.disposed || this.disposed) {
        return;
      }
      const files: IndexedFile[] = [];
      for (const cached of cache.files) {
        if (files.length >= this.maxFiles) {
          break;
        }
        files.push(cachedFileToIndexedFile(cached));
      }
      state.data = buildIndexData(state.workspacePath, files, cache.goModulePath, false);
      state.ready = true;
      state.lastIndexedAt = cache.generatedAt;
      state.stale = Date.now() - cache.generatedAt > this.cacheTtlMs;
    } catch (error) {
      this.logger.warn("context-engine: failed to load index cache", error);
    }
  }

  private startBackgroundRefresh(state: WorkspaceState): void {
    if (state.running || this.disposed || state.disposed) {
      return;
    }
    void this.runIndex(state).catch((error) => {
      this.logger.warn("context-engine: background refresh failed", error);
    });
  }

  private runIndex(state: WorkspaceState): Promise<void> {
    if (this.disposed || state.disposed) {
      return Promise.resolve();
    }
    if (state.running) {
      return state.running;
    }
    const run = this.performIndex(state)
      .catch((error) => {
        this.logger.warn("context-engine: index refresh failed", error);
      })
      .finally(() => {
        state.running = null;
      });
    state.running = run;
    return run;
  }

  private async performIndex(state: WorkspaceState): Promise<void> {
    let scan: ScanResult;
    try {
      scan = await scanWorkspace({
        workspacePath: state.workspacePath,
        maxFiles: this.maxFiles,
        extraIgnore: this.extraIgnore,
        logger: this.logger,
      });
    } catch (error) {
      this.logger.warn("context-engine: workspace scan failed", error);
      return;
    }
    if (this.disposed || state.disposed) {
      return;
    }

    if (scan.truncated) {
      this.logger.warn(
        `context-engine: scan truncated at ${this.maxFiles} files for ${state.workspacePath}`,
      );
    }

    const previousFiles = state.data?.files ?? new Map<string, IndexedFile>();
    const outcomes = await mapLimit<ScannedFile, IndexedFile>(
      scan.files,
      this.concurrency,
      (entry) => this.indexFile(state.workspacePath, entry, previousFiles.get(entry.path)),
    );
    if (this.disposed || state.disposed) {
      return;
    }

    const files: IndexedFile[] = [];
    for (const outcome of outcomes) {
      if (outcome) {
        files.push(outcome);
      }
    }

    // 扫描发现文件但全部读取失败（例如目录级权限/IO 故障）时，
    // 保留旧索引，避免用空结果覆盖可用缓存。
    if (files.length === 0 && scan.files.length > 0 && (state.data?.fileList.length ?? 0) > 0) {
      this.logger.warn("context-engine: all scanned files failed to read; keeping previous index");
      return;
    }

    const goModulePath = await readGoModulePath(state.workspacePath);
    const data = buildIndexData(state.workspacePath, files, goModulePath, scan.truncated);
    state.data = data;
    state.ready = true;
    state.stale = false;
    state.lastIndexedAt = data.generatedAt;

    if (this.cacheDir) {
      await writeIndexCache(this.cacheDir, state.workspacePath, data, this.logger);
    }
  }

  private async indexFile(
    workspacePath: string,
    entry: ScannedFile,
    previous: IndexedFile | undefined,
  ): Promise<IndexedFile | null> {
    const absolutePath = join(workspacePath, entry.path);
    try {
      const info = await stat(absolutePath);
      if (!info.isFile() || info.size === 0 || info.size > this.maxFileBytes) {
        return null;
      }
    } catch {
      return null;
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(absolutePath);
    } catch {
      return null;
    }
    if (buffer.byteLength === 0 || buffer.byteLength > this.maxFileBytes || looksBinary(buffer)) {
      return null;
    }

    const hash = createHash("sha256").update(buffer).digest("hex");
    if (previous && previous.hash === hash) {
      return previous;
    }

    let source = buffer.toString("utf8");
    if (source.charCodeAt(0) === 0xfeff) {
      source = source.slice(1);
    }

    const tokenStats = countSourceTokens(source);
    const language = entry.language;
    const extracted = language ? await this.extractFile(entry.path, language, source) : null;
    const symbols = extracted ? toContextSymbols(entry.path, extracted.symbols) : [];
    const imports = extracted ? extracted.imports : [];
    const textOnly = entry.textOnly || (language !== null && extracted === null);

    const symbolTokens = new Set<string>();
    for (const symbol of symbols) {
      const normalized = normalizeIdentifier(symbol.name);
      if (normalized.length >= 2) {
        symbolTokens.add(normalized);
      }
      for (const token of tokenizeIdentifier(symbol.name)) {
        symbolTokens.add(token);
      }
    }
    const terms = selectFileTerms(tokenStats.counts, symbolTokens);

    return {
      path: entry.path,
      language,
      hash,
      textOnly,
      symbols,
      imports,
      terms,
      length: tokenStats.total,
    };
  }

  private async extractFile(
    filePath: string,
    language: ContextLanguage,
    source: string,
  ): Promise<{ symbols: ExtractedSymbolDraft[]; imports: string[] } | null> {
    try {
      return await withSyntaxTree(
        language,
        source,
        (root) => extractSymbols(language, root, source),
        this.logger,
      );
    } catch (error) {
      // 语法损坏或 wasm 解析异常时退回文本索引，而不是让整个 workspace 失败。
      this.logger.debug(`context-engine: AST parse failed for ${filePath}`, error);
      return null;
    }
  }
}

function toContextSymbols(filePath: string, drafts: readonly ExtractedSymbolDraft[]): ContextSymbol[] {
  const symbols: ContextSymbol[] = [];
  const seen = new Set<string>();
  for (const draft of drafts) {
    const id = `${filePath}#${draft.kind}:${draft.name}:${draft.startLine}`;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    symbols.push({
      id,
      name: draft.name,
      kind: draft.kind,
      filePath,
      startLine: draft.startLine,
      endLine: draft.endLine,
      signature: draft.signature,
      exported: draft.exported,
      ...(draft.containerName ? { containerName: draft.containerName } : {}),
    });
  }
  return symbols;
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) {
      return true;
    }
  }
  return false;
}

async function readGoModulePath(workspacePath: string): Promise<string | null> {
  try {
    const content = await readFile(join(workspacePath, "go.mod"), "utf8");
    const match = /^\s*module\s+(\S+)/mu.exec(content);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
