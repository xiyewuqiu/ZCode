import type { DatabaseSync } from "node:sqlite";
import { isUint8Array } from "node:util/types";
import { validQuantizedVector, type QuantizedVectorRecord } from "./quantizedVectors.js";

/**
 * 向量表常驻缓存（Wave 0 之外的性能修复，从 sqliteStore 拆出以守住 max-lines）。
 *
 * 为什么必须缓存：语义检索每轮都会 `SELECT ... FROM vectors WHERE model_key = ?`，
 * 真实库 9 万条 1024 维向量约 128MB；每轮重新读一遍是纯同步 IO，会把 Host 主线程
 * 按住几十到上百毫秒。向量只在建库/增量时变化，用 `data_version`（跨进程）+
 * 事务提交（本进程）双条件失效即可。
 */
export class VectorCache {
  // 两张表每行只存一个模型；切换配置后不应让旧模型的整表副本常驻内存。
  private readonly cache = new Map<
    "vectors" | "file_vectors",
    { modelKey: string; records: QuantizedVectorRecord[] }
  >();
  private dataVersion: number | undefined;

  constructor(
    private readonly db: DatabaseSync,
    private readonly getDataVersion: () => number,
  ) {}

  getVectors(
    table: "vectors" | "file_vectors",
    keyColumn: "chunk_id" | "file_path",
    modelKey: string,
  ): QuantizedVectorRecord[] {
    // 空键不能认领旧库的无主向量；非空键与建库时逐字匹配，不能 trim 后串用另一个模型。
    if (!modelKey.trim()) return [];
    // data_version 属于整个连接。只查其中一张表时，也要一并释放另一张表的旧代副本。
    const dataVersion = this.getDataVersion();
    if (this.dataVersion !== dataVersion) {
      this.cache.clear();
      this.dataVersion = dataVersion;
    }
    const cached = this.cache.get(table);
    if (cached?.modelKey === modelKey) return cached.records;
    this.cache.delete(table);
    // 摘要更新与重新嵌入并非同一事务，旧库也可能残留同 id 的历史向量。
    // 只读模型和源版本都匹配的记录，补算期间由上层自然退回词法与图检索。
    const source =
      table === "vectors"
        ? "chunks c ON c.id = v.chunk_id AND c.content_hash = v.content_hash"
        : `file_summaries fs ON fs.file_path = v.file_path AND fs.summary_hash = v.summary_hash
           INNER JOIN files f ON f.file_path = fs.file_path AND f.sha256 = fs.file_sha256`;
    // SQLite 锁冲突或 I/O 错误不是模型离线，必须上报，不能伪装成向量表为空。
    // 在 SQLite 侧先拒绝非 BLOB 和长度不符的载荷，避免将坏行复制到 JS 堆，
    // 也避免畸形 INTEGER 在 node:sqlite 转为 number 时直接中断整条可选检索路。
    const rows = this.db.prepare(
      `SELECT v.${keyColumn} AS id, v.dims, v.scale, v.bin_sig, v.int8_vec
       FROM ${table} v INNER JOIN ${source} WHERE v.model_key = ?
         AND typeof(v.dims) = 'integer' AND v.dims > 0
         AND typeof(v.int8_vec) = 'blob' AND length(v.int8_vec) = v.dims
         AND typeof(v.bin_sig) = 'blob' AND length(v.bin_sig) = (v.dims + 7) / 8`,
    );
    const records: QuantizedVectorRecord[] = [];
    for (const row of rows.iterate(modelKey)) {
      // SQLite 类型亲和性不能确保 BLOB 列读到的就是字节数组；数字传给构造器会被当作分配长度。
      const { id, dims, scale, bin_sig: binary, int8_vec: int8 } = row;
      if (typeof id !== "string" || typeof dims !== "number" || typeof scale !== "number" ||
          !isUint8Array(binary) || !isUint8Array(int8)) continue;
      const record = { chunkId: id, dims, scale, binary, int8 };
      if (validQuantizedVector(record)) records.push(record);
    }
    // 扫描中外部提交会换版本；同连接写入则由 store.clearCaches 同步撤销本代。
    // 两种情况都丢弃整批，由查询快照判失效，不能把这次中断缓存成真实的零命中。
    if (this.getDataVersion() !== dataVersion || this.dataVersion !== dataVersion) {
      this.clear();
      return [];
    }
    this.cache.set(table, { modelKey, records });
    return records;
  }

  clear(): void {
    this.dataVersion = undefined;
    this.cache.clear();
  }
}
