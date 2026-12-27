import type { ContextEdge, ContextEngineLogger, ContextSymbol } from "./contract.js";
import { yieldToEventLoop } from "./async.js";
import { reconcileEdgeTargets } from "./edgeReconcile.js";
import type { ExtractedReferenceDraft } from "./extract/index.js";
import { createWorkspaceEdgeResolver, type FileReferenceInput, type WorkspaceEdgeResolver } from "./imports.js";
import { loadAllFilesForGraph, loadAllSymbolsGroupedByFile } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import { buildWorkspaceConfigResolver } from "./workspaceConfigResolver.js";

/**
 * 引用图（import / call / type_ref / jsx）重建（v3 M2 从 indexer 抽出）。
 * 只替换重算过的 source_file，绝不清全表。未知 refs 必须保留磁盘边；
 * 已解析且确实没有引用的文件才用空数组清理旧边。
 */
export interface EdgeRebuildInput {
  workspacePath: string;
  store: ContextSqliteStore;
  /** 本进程已解析过的文件引用；缺席表示该文件引用未知。 */
  refsByFile: ReadonlyMap<string, readonly ExtractedReferenceDraft[]>;
  logger: ContextEngineLogger;
  /** true 表示本代已被 pause/cancel 或持久 generation 作废。 */
  isInterrupted?: () => boolean;
}

export interface EdgePassChanges {
  updatedFiles: readonly string[];
  removedFiles: readonly string[];
  shouldRebuildAll: boolean;
  /** 本轮全扫的覆盖事实；增量批次不能推断整仓是否截断。 */
  fullScanTruncated?: boolean;
  /** 来自本批写入者，同时复核运行令牌、授权和持久构建代。 */
  isInterrupted: () => boolean;
}

/** 文件事务已提交，完成代尚未签发。先替换已解析的源边，再重绑受影响的未变调用方。 */
export async function rebuildEdgesAfterPass(input: EdgeRebuildInput & EdgePassChanges): Promise<void> {
  const { store, refsByFile, updatedFiles, removedFiles, shouldRebuildAll, isInterrupted } = input;
  const changedFiles = [...updatedFiles, ...removedFiles];
  if (isInterrupted() || (!changedFiles.length && !shouldRebuildAll)) return;
  const edgeInput = { ...input, knownGoModulePath: store.getMeta("go_module_path") };
  if (shouldRebuildAll) {
    await rebuildWorkspaceEdges(edgeInput);
    if (isInterrupted() || changedFiles.length === 0) return;
    // 大批量更新也走整图分支，但只替换 refs 已知的源。只有全部文件均已解析，才可跳过重绑，
    // 避免用同名导出的推断覆盖显式 import。完成前的持久标记仍可能属于上次截断，只认本轮覆盖。
    if (input.fullScanTruncated === false && store.getMeta("failed_file_count") === "0" &&
        refsByFile.size === store.getFileCount()) return;
  }
  const symbolsByFile = loadAllSymbolsGroupedByFile(store);
  if (!shouldRebuildAll && updatedFiles.length) {
    await rebuildEdgesForSubset({ ...edgeInput, sourceFiles: updatedFiles, symbolsByFile });
  }
  // 配置解析会让出执行权；暂停或外部抢代可能恰好发生在子集写入和重绑之间。
  if (!isInterrupted()) reconcileEdgeTargets({ store, symbolsByFile, changedFiles, isInterrupted });
}

// 解析窗口与写锁预算分开：解析要摊薄目录/导出表的构造成本，写入则要及时让出事件循环。
const MAX_SOURCES_PER_WINDOW = 1_024;
const MAX_DRAFTS_PER_WINDOW = 32_768;
const MAX_SOURCES_PER_TRANSACTION = 128;
const MAX_EDGES_PER_TRANSACTION = 4_096;

/** 增量：只重算指定 source files 的边。 */
export async function rebuildEdgesForSubset(
  input: EdgeRebuildInput & {
    sourceFiles: readonly string[];
    knownGoModulePath?: string | null;
    /** 复用调用方刚加载的符号表快照，避免同一轮加载两次。 */
    symbolsByFile?: ReadonlyMap<string, ContextSymbol[]>;
  },
): Promise<void> {
  await rebuildKnownSources(input, new Set(input.sourceFiles));
}

/** 全量：只重算 refs 已知的文件，其余文件保留库中已有的边。 */
export async function rebuildWorkspaceEdges(
  input: EdgeRebuildInput & { knownGoModulePath?: string | null },
): Promise<void> {
  await rebuildKnownSources(input);
}

async function rebuildKnownSources(
  input: EdgeRebuildInput & {
    knownGoModulePath?: string | null;
    symbolsByFile?: ReadonlyMap<string, ContextSymbol[]>;
  },
  subset?: ReadonlySet<string>,
): Promise<void> {
  assertEdgeRebuildActive(input);
  if (subset?.size === 0) return;
  const allFiles = loadAllFilesForGraph(input.store);
  if (!allFiles.length) {
    // 全量构建后工作区已为空时，文件删除不会级联清理无外键的 edges；只在全量入口清空残留边。
    if (!subset) {
      input.store.runTransaction(
        () => input.store.clearAllEdgesInTransaction(),
        () => !input.isInterrupted?.(),
      );
    }
    return;
  }
  if (!input.refsByFile.size) return;
  const knownPaths = new Set(allFiles.map((file) => file.path));
  const configResolver = await buildWorkspaceConfigResolver(input.workspacePath, [...knownPaths]);
  assertEdgeRebuildActive(input);
  let symbolsByFile = input.symbolsByFile;
  let edgeResolver: WorkspaceEdgeResolver | undefined;
  let resolverHasSymbols = false;
  const goModulePath = input.knownGoModulePath !== undefined
    ? input.knownGoModulePath : input.store.getMeta("go_module_path");

  // 一次性解析全仓既复制整张边图，又会撞到 buildImportGraph 的全局边数上限，
  // 后半仓的显式 import 会被当成没有。只分割源文件，所有窗口仍使用同一份全仓目标快照。
  let files: FileReferenceInput[] = [];
  let drafts = 0;
  const flush = async (): Promise<void> => {
    assertEdgeRebuildActive(input);
    const grouped = new Map<string, ContextEdge[]>();
    for (const file of files) grouped.set(file.filePath, []);
    if (drafts > 0) {
      // 纯文本或只含 import 的窗口无需遍历整仓导出符号表。
      const hasReferences = files.some((file) => file.references.length > 0);
      if (hasReferences) symbolsByFile ??= loadAllSymbolsGroupedByFile(input.store);
      if (!edgeResolver || (hasReferences && !resolverHasSymbols)) {
        edgeResolver = createWorkspaceEdgeResolver({
          symbolsByFile: hasReferences && symbolsByFile ? symbolsByFile : new Map(),
          knownPaths,
          goModulePath,
          configResolver,
        });
        resolverHasSymbols = hasReferences;
      }
      const { edges } = edgeResolver.resolve(files);
      assertEdgeRebuildActive(input);
      for (const edge of edges) grouped.get(edge.sourceFile)!.push(edge);
    }
    files = [];
    drafts = 0;
    await replaceSourceBatches(input, grouped);
  };

  let skipped = 0;
  for (const file of allFiles) {
    if (subset && !subset.has(file.path)) continue;
    const references = input.refsByFile.get(file.path);
    if (!references) {
      skipped += 1;
      continue;
    }
    const count = file.imports.length + references.length;
    if (files.length && (files.length >= MAX_SOURCES_PER_WINDOW || drafts + count > MAX_DRAFTS_PER_WINDOW)) {
      await flush();
    }
    files.push({ filePath: file.path, imports: file.imports, references });
    drafts += count;
  }
  if (files.length) await flush();
  if (skipped) input.logger.debug(`context-engine: preserving ${skipped} edge sources without hydrated references`);
}

async function replaceSourceBatches(
  input: EdgeRebuildInput,
  grouped: ReadonlyMap<string, ContextEdge[]>,
): Promise<void> {
  const batch = new Map<string, ContextEdge[]>();
  let edgeCount = 0;
  const commit = async (): Promise<void> => {
    assertEdgeRebuildActive(input);
    // 同一源文件的删旧和插新不可拆分。事务锁内及提交前复核运行代，store 同时复核授权代。
    input.store.runTransaction(() => input.store.replaceEdgesForFiles(batch), () => !input.isInterrupted?.());
    batch.clear();
    edgeCount = 0;
    await yieldToEventLoop();
    assertEdgeRebuildActive(input);
  };
  for (const [sourceFile, edges] of grouped) {
    if (batch.size && (batch.size >= MAX_SOURCES_PER_TRANSACTION || edgeCount + edges.length > MAX_EDGES_PER_TRANSACTION)) {
      await commit();
    }
    batch.set(sourceFile, edges);
    edgeCount += edges.length;
  }
  if (batch.size) await commit();
}

function assertEdgeRebuildActive(input: EdgeRebuildInput): void {
  if (!input.isInterrupted?.()) return;
  // 过期代在配置解析后也必须显式失败；静默 return 会让外层误签 complete。
  const error = new Error("context-engine: index generation changed during edge rebuild") as Error & {
    code?: string;
  };
  error.code = "index_generation_changed";
  throw error;
}
