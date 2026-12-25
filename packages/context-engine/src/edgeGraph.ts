import type { ContextEdge, ContextEngineLogger, ContextSymbol } from "./contract.js";
import type { ExtractedReferenceDraft } from "./extract/index.js";
import { resolveAllWorkspaceEdges } from "./imports.js";
import { loadAllFilesForGraph, loadAllSymbolsGroupedByFile } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import { buildWorkspaceConfigResolver } from "./workspaceConfigResolver.js";

/**
 * 引用图（import / call / type_ref / jsx）重建（v3 M2 从 indexer 抽出）。
 *
 * 两条不变量：
 * 1. **只替换重算过的 source_file**，绝不 `DELETE FROM edges` 清全表——
 *    冷启动后 `refsByFile` 只包含本轮变化的文件，整表重建会抹掉未变化文件的调用边；
 * 2. 没有内存引用的文件保留库里的旧行（内容没变，旧边仍然有效）。
 */

export interface EdgeRebuildInput {
  workspacePath: string;
  store: ContextSqliteStore;
  /** 本进程已解析过的文件引用；缺席表示该文件引用未知。 */
  refsByFile: ReadonlyMap<string, readonly ExtractedReferenceDraft[]>;
  logger: ContextEngineLogger;
}

/** 增量：只重算指定 source files 的边（refs 必须已知，否则会写入空引用）。 */
export async function rebuildEdgesForSubset(
  input: EdgeRebuildInput & {
    sourceFiles: readonly string[];
    knownGoModulePath?: string | null;
    /** 复用调用方刚加载的符号表快照，避免同一轮加载两次。 */
    symbolsByFile?: ReadonlyMap<string, ContextSymbol[]>;
  },
): Promise<void> {
  const { sourceFiles } = input;
  if (sourceFiles.length === 0) return;
  const allFiles = loadAllFilesForGraph(input.store);
  if (allFiles.length === 0) return;
  const knownPaths = new Set(allFiles.map((file) => file.path));
  const symbolsByFile = input.symbolsByFile ?? loadAllSymbolsGroupedByFile(input.store);
  const configResolver = await buildWorkspaceConfigResolver(input.workspacePath, [...knownPaths]);
  const goModulePath =
    input.knownGoModulePath !== undefined
      ? input.knownGoModulePath
      : input.store.getMeta("go_module_path");

  const fileMap = new Map(allFiles.map((file) => [file.path, file]));
  const subsetInputs = sourceFiles
    .map((path) => fileMap.get(path))
    .filter((file): file is NonNullable<typeof file> => Boolean(file))
    .map((file) => ({
      filePath: file.path,
      imports: file.imports,
      references: input.refsByFile.get(file.path) ?? [],
    }));
  if (subsetInputs.length === 0) return;

  const { edges } = resolveAllWorkspaceEdges({
    files: subsetInputs,
    symbolsByFile,
    knownPaths,
    goModulePath,
    configResolver,
  });

  const grouped = new Map<string, ContextEdge[]>();
  for (const sourceFile of sourceFiles) grouped.set(sourceFile, []);
  for (const edge of edges) {
    grouped.get(edge.sourceFile)?.push(edge);
  }
  input.store.runTransaction(() => {
    input.store.replaceEdgesForFiles(grouped);
  });
}

/** 全量：只重算 refs 已知的文件，其余文件保留库中已有的边。 */
export async function rebuildWorkspaceEdges(
  input: EdgeRebuildInput & { knownGoModulePath?: string | null },
): Promise<void> {
  const allFiles = loadAllFilesForGraph(input.store);
  if (allFiles.length === 0) return;
  const knownPaths = new Set(allFiles.map((file) => file.path));
  const symbolsByFile = loadAllSymbolsGroupedByFile(input.store);
  const configResolver = await buildWorkspaceConfigResolver(input.workspacePath, [...knownPaths]);
  const goModulePath =
    input.knownGoModulePath !== undefined
      ? input.knownGoModulePath
      : input.store.getMeta("go_module_path");

  const filesWithKnownRefs = allFiles.filter((file) => input.refsByFile.has(file.path));
  if (filesWithKnownRefs.length === 0) {
    input.logger.debug(
      "context-engine: skip workspace edge rebuild; no in-memory references after restart",
    );
    return;
  }
  if (filesWithKnownRefs.length < allFiles.length) {
    input.logger.debug(
      `context-engine: partial edge rebuild ${filesWithKnownRefs.length}/${allFiles.length}; keeping stored edges for unchanged files`,
    );
  }

  const fileInputs = filesWithKnownRefs.map((file) => ({
    filePath: file.path,
    imports: file.imports,
    references: input.refsByFile.get(file.path) ?? [],
  }));
  const { edges } = resolveAllWorkspaceEdges({
    files: fileInputs,
    symbolsByFile,
    knownPaths,
    goModulePath,
    configResolver,
  });

  const grouped = new Map<string, ContextEdge[]>();
  for (const file of filesWithKnownRefs) grouped.set(file.path, []);
  for (const edge of edges) {
    grouped.get(edge.sourceFile)?.push(edge);
  }
  input.store.runTransaction(() => {
    input.store.replaceEdgesForFiles(grouped);
  });
}
