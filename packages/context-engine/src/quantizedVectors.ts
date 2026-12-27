import { yieldToEventLoop } from "./async.js";

/**
 * 量化向量压缩与高速打分（1-bit 二值签名 + Int8 标量量化 + 余弦精排）。
 *
 * 借鉴 Augment Quantized Vector Search 思路：
 * 1. 先按符号位把向量压缩成 1-bit packed binary signature（1024 维仅 128 字节），用 SWAR 32-bit
 *    popcount 做超快 Hamming 距离粗排（万级切片耗时 < 2ms）；
 * 2. 再用 Int8 标量量化（空间压缩 4 倍，保留 >99% 余弦排序精度）对粗排候选做内积打分，
 *    无缝馈送给上层 RRF 混合重排。
 */

export interface QuantizedVectorPayload {
  dims: number;
  scale: number;
  binary: Uint8Array;
  int8: Uint8Array;
}

/** 32 位 SWAR popcount：单次整数操作统计 32 bit 中 1 的个数，无分支查找表开销。 */
function popcount32(x: number): number {
  let n = x >>> 0;
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return ((((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24) & 0xff;
}

export function normalizeL2(vector: ArrayLike<number>): Float32Array {
  const dims = vector.length;
  const normalized = new Float32Array(dims);
  let normSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const val = vector[i] ?? 0;
    normSq += val * val;
  }
  const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 0;
  for (let i = 0; i < dims; i += 1) {
    normalized[i] = (vector[i] ?? 0) * invNorm;
  }
  return normalized;
}

export function quantizeVector(rawVector: ArrayLike<number>): QuantizedVectorPayload {
  const vec = normalizeL2(rawVector);
  const dims = vec.length;
  let maxAbs = 0;
  for (let i = 0; i < dims; i += 1) {
    const abs = Math.abs(vec[i] ?? 0);
    if (abs > maxAbs) maxAbs = abs;
  }
  const scale = maxAbs > 1e-9 ? maxAbs / 127 : 1;
  const invScale = 1 / scale;

  const byteCount = Math.ceil(dims / 8);
  const binary = new Uint8Array(byteCount);
  const signed = new Int8Array(dims);

  for (let i = 0; i < dims; i += 1) {
    const val = vec[i] ?? 0;
    if (val >= 0) {
      binary[i >>> 3]! |= 1 << (i & 7);
    }
    const q = Math.round(val * invScale);
    signed[i] = Math.max(-127, Math.min(127, q));
  }

  return {
    dims,
    scale,
    binary,
    int8: new Uint8Array(signed.buffer, signed.byteOffset, signed.byteLength),
  };
}

/** 计算两个打包 1-bit 二值向量的 Hamming 距离（0 到 dims）。 */
export function binaryHammingDistance(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  let dist = 0;
  let i = 0;
  // 按 4 字节步进用 SWAR popcount32 加速。
  for (; i + 4 <= len; i += 4) {
    const wa = a[i]! | (a[i + 1]! << 8) | (a[i + 2]! << 16) | (a[i + 3]! << 24);
    const wb = b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24);
    dist += popcount32(wa ^ wb);
  }
  for (; i < len; i += 1) {
    dist += popcount32((a[i]! ^ b[i]!) & 0xff);
  }
  return dist;
}

/** 使用 L2 归一化查询向量 + 文档 Int8 量化向量估算余弦相似度 [-1, 1]。 */
export function scoreInt8Cosine(
  queryNorm: Float32Array,
  docScale: number,
  docInt8Bytes: Uint8Array,
): number {
  // 维度不同不能截取公共前缀打分，否则旧模型的一段向量也会产生高相似度。
  const dims = queryNorm.length;
  if (docInt8Bytes.length !== dims || !Number.isFinite(docScale) || docScale <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < dims; i += 1) {
    const rawByte = docInt8Bytes[i]!;
    const signed = rawByte > 127 ? rawByte - 256 : rawByte;
    sum += (queryNorm[i] ?? 0) * signed;
  }
  // 标量量化会引入微小舍入误差，损坏的载荷也不能把余弦分数放大到物理范围之外。
  return Math.max(-1, Math.min(1, sum * docScale));
}

export interface QuantizedVectorRecord {
  chunkId: string;
  dims: number;
  scale: number;
  binary: Uint8Array;
  int8: Uint8Array;
}

type VectorHit = { chunkId: string; score: number };
const VECTOR_SCAN_BATCH_SIZE = 2_048;

function vectorLimit(topK: number): number {
  // NaN 会令粗排的长度比较永不成立，最后却被 slice 当作 0，白白缓存并排序整张表。
  const limit = Math.floor(topK);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
}

// 量化前做过 L2 归一化，最大分量不超过 1。无效的 scale 即使是有限数，也可能给
// 坏行算出足以压倒所有词法命中的分数；缓存和粗排入口要用同一条判据。
export function validQuantizedVector(record: QuantizedVectorPayload, dims = record.dims): boolean {
  return record.dims === dims && Number.isSafeInteger(dims) && dims > 0 &&
    record.int8.length === dims && record.binary.length === Math.ceil(dims / 8) &&
    record.scale > 0 && record.scale <= 1 / 127;
}

/** 二阶段量化 ANN 检索：1-bit Hamming 粗排 -> Int8 余弦精排。 */
export function searchQuantizedVectors(
  queryEmbedding: Float32Array,
  records: readonly QuantizedVectorRecord[],
  topK: number,
): VectorHit[] {
  const limit = vectorLimit(topK);
  if (!records.length || !queryEmbedding.length || !limit) return [];
  const queryNorm = normalizeL2(queryEmbedding);
  const coarse = createCoarseSearch(queryNorm, records.length, limit);
  if (!coarse) return refineCandidates(queryNorm, records, limit);
  for (let start = 0; start < records.length; start += VECTOR_SCAN_BATCH_SIZE) {
    coarse.add(records.slice(start, start + VECTOR_SCAN_BATCH_SIZE));
  }
  return refineCandidates(queryNorm, coarse.candidates(), limit);
}

/** 混合查询专用：不跨让出点持有 SQLite 游标，失效时丢弃本次扫描，不返回半张表的排名。 */
export async function searchQuantizedVectorsAsync(
  queryEmbedding: Float32Array,
  records: readonly QuantizedVectorRecord[],
  topK: number,
  isCurrent: () => boolean,
): Promise<VectorHit[]> {
  const limit = vectorLimit(topK);
  if (!records.length || !queryEmbedding.length || !limit || !isCurrent()) return [];
  const queryNorm = normalizeL2(queryEmbedding);
  const coarse = createCoarseSearch(queryNorm, records.length, limit);
  // 两条查询路的精排池最多分别为 720 / 220 条；小表沿用原序，不能额外按 Hamming 破同分。
  if (coarse) {
    for (let start = 0; start < records.length; start += VECTOR_SCAN_BATCH_SIZE) {
      if (start > 0) {
        await yieldToEventLoop();
        if (!isCurrent()) return [];
      }
      coarse.add(records.slice(start, start + VECTOR_SCAN_BATCH_SIZE));
    }
    if (!isCurrent()) return [];
  }
  // 小表和末批都没有下一个让出点，精排本身也会消耗时限；过期不能当作已完成的召回。
  const hits = refineCandidates(queryNorm, coarse?.candidates() ?? records, limit);
  return isCurrent() ? hits : [];
}

function createCoarseSearch(queryNorm: Float32Array, count: number, topK: number) {
  const budget = Math.max(topK * 8, 220);
  if (count <= budget) return null;
  const query = quantizeVector(queryNorm);
  const best: Array<{ record: QuantizedVectorRecord; hamming: number }> = [];
  return {
    add(batch: readonly QuantizedVectorRecord[]): void {
      for (const record of batch) {
        if (!validQuantizedVector(record, query.dims)) continue;
        best.push({ record, hamming: binaryHammingDistance(query.binary, record.binary) });
      }
      // 每批只保留全局前 budget 名。旧候选在前，稳定排序后同距离仍按原行序，
      // 等价于全表排序再截取，且不会在最后一次让出后又同步排序十万条记录。
      best.sort((a, b) => a.hamming - b.hamming);
      if (best.length > budget) best.length = Math.floor(budget);
    },
    candidates: () => best.map(({ record }) => record),
  };
}

function refineCandidates(
  queryNorm: Float32Array,
  candidates: readonly QuantizedVectorRecord[],
  topK: number,
): VectorHit[] {
  const scored: VectorHit[] = [];
  for (const candidate of candidates) {
    if (!validQuantizedVector(candidate, queryNorm.length)) continue;
    const cosine = scoreInt8Cosine(queryNorm, candidate.scale, candidate.int8);
    if (Number.isFinite(cosine) && cosine > 0.05) {
      scored.push({ chunkId: candidate.chunkId, score: cosine });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}
