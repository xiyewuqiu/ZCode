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
  const dims = Math.min(queryNorm.length, docInt8Bytes.byteLength);
  let sum = 0;
  for (let i = 0; i < dims; i += 1) {
    const rawByte = docInt8Bytes[i]!;
    const signed = rawByte > 127 ? rawByte - 256 : rawByte;
    sum += (queryNorm[i] ?? 0) * signed;
  }
  return sum * docScale;
}

export interface QuantizedVectorRecord {
  chunkId: string;
  dims: number;
  scale: number;
  binary: Uint8Array;
  int8: Uint8Array;
}

/** 二阶段量化 ANN 检索：1-bit Hamming 粗排 -> Int8 余弦精排。 */
export function searchQuantizedVectors(
  queryEmbedding: Float32Array,
  records: readonly QuantizedVectorRecord[],
  topK: number,
): Array<{ chunkId: string; score: number }> {
  if (records.length === 0 || topK <= 0) return [];
  const queryNorm = normalizeL2(queryEmbedding);
  const queryQuantized = quantizeVector(queryNorm);
  const coarseBudget = Math.min(records.length, Math.max(topK * 8, 220));

  let candidates: readonly QuantizedVectorRecord[];
  if (records.length <= coarseBudget) {
    candidates = records;
  } else {
    const coarseScored = Array.from<{ record: QuantizedVectorRecord; hamming: number }>({
      length: records.length,
    });
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i]!;
      coarseScored[i] = {
        record: rec,
        hamming:
          rec.dims === queryQuantized.dims
            ? binaryHammingDistance(queryQuantized.binary, rec.binary)
            : Number.MAX_SAFE_INTEGER,
      };
    }
    coarseScored.sort((a, b) => a.hamming - b.hamming);
    candidates = coarseScored.slice(0, coarseBudget).map((entry) => entry.record);
  }

  const scored: Array<{ chunkId: string; score: number }> = [];
  for (const candidate of candidates) {
    if (candidate.dims !== queryNorm.length) continue;
    const cosine = scoreInt8Cosine(queryNorm, candidate.scale, candidate.int8);
    if (cosine > 0.05) {
      scored.push({ chunkId: candidate.chunkId, score: cosine });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}
