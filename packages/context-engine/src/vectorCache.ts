import type { DatabaseSync } from "node:sqlite";
import type { QuantizedVectorRecord } from "./quantizedVectors.js";

/**
 * 向量表常驻缓存（Wave 0 之外的性能修复，从 sqliteStore 拆出以守住 max-lines）。
 *
 * 为什么必须缓存：语义检索每轮都会 `SELECT ... FROM vectors WHERE model_key = ?`，
 * 真实库 9 万条 1024 维向量约 128MB；每轮重新读一遍是纯同步 IO，会把 Host 主线程
 * 按住几十到上百毫秒。向量只在建库/增量时变化，用 `data_version`（跨进程）+
 * 事务提交（本进程）双条件失效即可。
 */
export class VectorCache {
  private readonly cache = new Map<
    string,
    { dataVersion: number; records: QuantizedVectorRecord[] }
  >();

  constructor(
    private readonly db: DatabaseSync,
    private readonly getDataVersion: () => number,
  ) {}

  getVectors(
    table: "vectors" | "file_vectors",
    keyColumn: "chunk_id" | "file_path",
    modelKey: string,
  ): QuantizedVectorRecord[] {
    const cacheKey = `${table}:${modelKey}`;
    const dataVersion = this.getDataVersion();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.dataVersion === dataVersion) {
      return cached.records;
    }
    try {
      const rows = this.db
        .prepare(
          `SELECT ${keyColumn} AS id, dims, scale, bin_sig, int8_vec FROM ${table} WHERE model_key = ?`,
        )
        .all(modelKey) as Array<{
        id: string;
        dims: number;
        scale: number;
        bin_sig: Uint8Array;
        int8_vec: Uint8Array;
      }>;
      const records = rows.map((row) => ({
        chunkId: row.id,
        dims: row.dims,
        scale: row.scale,
        binary: row.bin_sig instanceof Uint8Array ? row.bin_sig : new Uint8Array(row.bin_sig),
        int8: row.int8_vec instanceof Uint8Array ? row.int8_vec : new Uint8Array(row.int8_vec),
      }));
      this.cache.set(cacheKey, { dataVersion, records });
      return records;
    } catch {
      // 旧库/只读目录等异常：返回空，让上层退回词法+图，不阻断查询。
      return [];
    }
  }

  clear(): void {
    this.cache.clear();
  }
}
