import type { ContextLanguage, ContextSymbol } from "./contract.js";
import { buildImportGraph } from "./imports.js";
import {
  normalizeIdentifier,
  tokenizeIdentifier,
  tokenizePathSegments,
  type TermFrequency,
} from "./tokenizer.js";

/** 单文件索引元数据：不保留文件全文，查询时按需读片段。 */
export interface IndexedFile {
  path: string;
  language: ContextLanguage | null;
  hash: string;
  textOnly: boolean;
  symbols: readonly ContextSymbol[];
  imports: readonly string[];
  /** 进入倒排索引/缓存的有界词表。 */
  terms: readonly TermFrequency[];
  /** 文档长度：完整 token 计数（用于 BM25 长度归一化）。 */
  length: number;
}

export interface SymbolRef {
  filePath: string;
  symbol: ContextSymbol;
}

export interface IndexData {
  workspacePath: string;
  files: ReadonlyMap<string, IndexedFile>;
  fileList: readonly IndexedFile[];
  symbolList: readonly ContextSymbol[];
  invertedIndex: ReadonlyMap<string, ReadonlyMap<string, number>>;
  symbolTokenIndex: ReadonlyMap<string, readonly SymbolRef[]>;
  /** 文件路径分词结果，查询时用于路径精确/分段加权。 */
  pathTokens: ReadonlyMap<string, ReadonlySet<string>>;
  /** 文件 -> 直接 import 的 workspace 文件（1-hop 扩展的向下边）。 */
  importTargets: ReadonlyMap<string, readonly string[]>;
  /** 文件 -> 直接 import 它的 workspace 文件（1-hop 扩展的向上边）。 */
  importersByFile: ReadonlyMap<string, readonly string[]>;
  averageDocumentLength: number;
  generatedAt: number;
  goModulePath: string | null;
  truncated: boolean;
}

/** 倒排索引的全局 posting 上限；超出后停止加入新 posting，保证内存有界。 */
export const MAX_POSTINGS = 250_000;
/** 符号名 token 索引上限。 */
export const MAX_SYMBOL_INDEX_ENTRIES = 300_000;

export function buildIndexData(
  workspacePath: string,
  fileList: readonly IndexedFile[],
  goModulePath: string | null,
  truncated: boolean,
): IndexData {
  const files = new Map<string, IndexedFile>();
  const symbolList: ContextSymbol[] = [];
  for (const file of fileList) {
    files.set(file.path, file);
    for (const symbol of file.symbols) {
      symbolList.push(symbol);
    }
  }

  const pathTokens = new Map<string, ReadonlySet<string>>();
  for (const file of fileList) {
    pathTokens.set(file.path, new Set(tokenizePathSegments(file.path)));
  }
  const importGraph = buildImportGraph(fileList, files, goModulePath);

  const invertedIndex = new Map<string, Map<string, number>>();
  let postings = 0;
  for (const file of fileList) {
    if (postings >= MAX_POSTINGS) {
      break;
    }
    for (const term of file.terms) {
      if (postings >= MAX_POSTINGS) {
        break;
      }
      let bucket = invertedIndex.get(term.token);
      if (!bucket) {
        bucket = new Map<string, number>();
        invertedIndex.set(term.token, bucket);
      }
      bucket.set(file.path, term.count);
      postings += 1;
    }
  }

  const symbolTokenIndex = new Map<string, SymbolRef[]>();
  let symbolEntries = 0;
  outer: for (const file of fileList) {
    for (const symbol of file.symbols) {
      if (symbolEntries >= MAX_SYMBOL_INDEX_ENTRIES) {
        break outer;
      }
      const tokens = new Set<string>();
      const normalized = normalizeIdentifier(symbol.name);
      if (normalized.length >= 2) {
        tokens.add(normalized);
      }
      for (const token of tokenizeIdentifier(symbol.name)) {
        tokens.add(token);
      }
      if (symbol.containerName) {
        for (const token of tokenizeIdentifier(symbol.containerName)) {
          tokens.add(token);
        }
      }
      for (const token of tokens) {
        let bucket = symbolTokenIndex.get(token);
        if (!bucket) {
          bucket = [];
          symbolTokenIndex.set(token, bucket);
        }
        bucket.push({ filePath: file.path, symbol });
        symbolEntries += 1;
      }
    }
  }

  let totalLength = 0;
  for (const file of fileList) {
    totalLength += file.length;
  }

  return {
    workspacePath,
    files,
    fileList,
    symbolList,
    invertedIndex,
    symbolTokenIndex,
    pathTokens,
    importTargets: importGraph.targetsByFile,
    importersByFile: importGraph.importersByFile,
    averageDocumentLength: fileList.length > 0 ? totalLength / fileList.length : 0,
    generatedAt: Date.now(),
    goModulePath,
    truncated,
  };
}
