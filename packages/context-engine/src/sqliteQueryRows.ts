import type { ContextSymbol } from "./contract.js";
import type { ContextSqliteStore, StoredChunkRow } from "./sqliteStore.js";

// SQLite 行类型、映射与参数查询辅助（从 sqliteQueries.ts 拆出以控制单文件体积）。

export function queryRows<T>(
  store: ContextSqliteStore,
  sql: string,
  ...params: Array<string | number | Uint8Array | null>
): T[] {
  return store.db.prepare(sql).all(...params) as unknown as T[];
}

export interface SymbolDbRow {
  id: string;
  file_path: string;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  doc_start_line: number | null;
  signature: string;
  exported: number;
  container_name: string | null;
}

export interface ChunkDbRow {
  id: string;
  file_path: string;
  chunk_index: number;
  symbol_name: string | null;
  kind: string | null;
  start_line: number;
  end_line: number;
  signature: string | null;
  content_hash: string;
  content: string;
  tokens_approx: number;
}

export function mapSymbolRow(row: SymbolDbRow): ContextSymbol {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as ContextSymbol["kind"],
    filePath: row.file_path,
    startLine: row.start_line,
    endLine: row.end_line,
    ...(typeof row.doc_start_line === "number" ? { docStartLine: row.doc_start_line } : {}),
    signature: row.signature,
    exported: row.exported === 1,
    ...(row.container_name ? { containerName: row.container_name } : {}),
  };
}

export function mapChunkRow(row: ChunkDbRow): StoredChunkRow {
  return {
    id: row.id,
    filePath: row.file_path,
    chunkIndex: row.chunk_index,
    ...(row.symbol_name ? { symbolName: row.symbol_name } : {}),
    ...(row.kind ? { kind: row.kind } : {}),
    startLine: row.start_line,
    endLine: row.end_line,
    ...(row.signature ? { signature: row.signature } : {}),
    contentHash: row.content_hash,
    content: row.content,
    tokensApprox: row.tokens_approx,
  };
}

export function parseImports(raw: string): string[] {
  // 导入列表损坏不是“没有导入”。伪造空数组会让边重建覆盖上一份有效关系并误签完成代。
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("context-engine: invalid files.imports_json");
  }
  return parsed;
}
