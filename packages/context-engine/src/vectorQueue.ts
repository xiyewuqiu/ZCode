import { setTimeout as delay } from "node:timers/promises";
import type {
  ContextEmbeddingProvider,
  ContextEngineLogger,
  ContextFileSummaryEnricher,
} from "./contract.js";
import { sanitizeContextTextInput } from "./embeddingClient.js";
import {
  ensureStructuralFileSummaries,
  processFileSummaryEnrichmentQueue,
} from "./fileSummaryQueue.js";
import { quantizeVector } from "./quantizedVectors.js";
import {
  listPendingFileVectors,
  listPendingVectorChunks,
  type PendingVectorChunkRow,
} from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";

const VECTOR_BATCH_SIZE = 24;
const VECTOR_CONCURRENCY = 4;
const MAX_EMBED_TEXT_CHARS = 12_000;
const MAX_BATCH_EMBED_CHARS = 64_000;
const FALLBACK_COMPACT_EMBED_CHARS = 6_000;
const MAX_ENRICH_ROUNDS_PER_CYCLE = 6;
const ENRICH_INITIAL_DELAY_MS = 1_200;
const ENRICH_ROUND_INTERVAL_MS = 250;
const WAL_CHECKPOINT_INTERVAL_ROUNDS = 20;
const TRANSIENT_BACKOFF_MS = [1_000, 2_500, 5_000] as const;

function formatChunkEmbeddingText(
  chunk: PendingVectorChunkRow,
  maxChars = MAX_EMBED_TEXT_CHARS,
): string {
  const headerParts: string[] = [
    `File: ${chunk.filePath}${chunk.language ? ` (${chunk.language})` : ""}`,
  ];
  if (chunk.imports.length > 0) {
    headerParts.push(`Imports: ${chunk.imports.slice(0, 8).join(", ")}`);
  }
  if (chunk.fileSummary) {
    const firstSummaryLine = chunk.fileSummary
      .split(/\r?\n/u)
      .find((line) => line.trim() && !line.startsWith("File:"));
    if (firstSummaryLine) {
      headerParts.push(`Context: ${firstSummaryLine.slice(0, 180)}`);
    }
  }
  if (chunk.symbolName || chunk.signature) {
    const kindPrefix = chunk.kind ? `${chunk.kind} ` : "";
    const sigPart = chunk.signature ? ` — ${chunk.signature.slice(0, 180)}` : "";
    headerParts.push(`Symbol: ${kindPrefix}${chunk.symbolName ?? ""}${sigPart}`);
  }
  const combined = `${headerParts.join("\n")}\n${chunk.content}`;
  return sanitizeContextTextInput(combined, maxChars);
}

function packTextBatches<T>(
  items: readonly T[],
  getText: (item: T) => string,
  maxItems: number,
  maxTotalChars: number,
): Array<Array<{ item: T; text: string }>> {
  const batches: Array<Array<{ item: T; text: string }>> = [];
  let current: Array<{ item: T; text: string }> = [];
  let currentChars = 0;

  for (const item of items) {
    const text = getText(item);
    if (!text) continue;
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentChars + text.length > maxTotalChars)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push({ item, text });
    currentChars += text.length;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function isNonRecoverableAuthError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\bHTTP (?:401|403)\b/u.test(msg);
}

function isDeterministicPayloadError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\bHTTP (?:400|413|422)\b/u.test(msg);
}

async function waitBackoff(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // 取消中断时直接返回
  }
}

async function embedWithRetry(
  provider: ContextEmbeddingProvider,
  texts: readonly string[],
  signal: AbortSignal,
): Promise<Float32Array[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= TRANSIENT_BACKOFF_MS.length; attempt += 1) {
    if (signal.aborted) {
      throw new Error("aborted");
    }
    try {
      return await provider.embed(texts, "document", signal);
    } catch (error) {
      lastError = error;
      if (
        signal.aborted ||
        isNonRecoverableAuthError(error) ||
        isDeterministicPayloadError(error)
      ) {
        throw error;
      }
      const waitMs = TRANSIENT_BACKOFF_MS[attempt];
      if (waitMs === undefined) break;
      await waitBackoff(waitMs, signal);
    }
  }
  throw lastError;
}

async function embedPendingFileVectors(input: {
  store: ContextSqliteStore;
  provider: ContextEmbeddingProvider;
  targetModelKey: string;
  isDisposed: () => boolean;
  signal: AbortSignal;
  logger: ContextEngineLogger;
  onBatchCommitted: () => void;
}): Promise<boolean> {
  let embeddedAny = false;
  while (!input.isDisposed() && !input.signal.aborted) {
    const batch = listPendingFileVectors(input.store, input.targetModelKey, VECTOR_BATCH_SIZE);
    if (batch.length === 0) break;

    let embeddings: Float32Array[];
    try {
      embeddings = await embedWithRetry(
        input.provider,
        batch.map((item) => sanitizeContextTextInput(item.summary, MAX_EMBED_TEXT_CHARS)),
        input.signal,
      );
    } catch (error) {
      if (!input.signal.aborted) {
        input.logger.warn("context-engine: file vector batch paused", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return embeddedAny;
    }
    if (input.isDisposed() || input.signal.aborted) return embeddedAny;

    const toWrite: Array<{
      filePath: string;
      summaryHash: string;
      dims: number;
      scale: number;
      binary: Uint8Array;
      int8: Uint8Array;
    }> = [];
    for (let i = 0; i < batch.length; i += 1) {
      const vec = embeddings[i];
      const row = batch[i]!;
      if (!vec || vec.length === 0) continue;
      const q = quantizeVector(vec);
      toWrite.push({
        filePath: row.filePath,
        summaryHash: row.summaryHash,
        dims: q.dims,
        scale: q.scale,
        binary: q.binary,
        int8: q.int8,
      });
    }
    if (toWrite.length === 0) break;
    input.store.upsertFileVectorsInTransaction(input.targetModelKey, toWrite);
    embeddedAny = true;
    input.onBatchCommitted();
  }
  return embeddedAny;
}

async function runEnrichmentMicroPass(input: {
  store: ContextSqliteStore;
  workspacePath: string;
  getProvider: () => ContextEmbeddingProvider | null;
  targetModelKey: string;
  fileSummaryEnricher?: ContextFileSummaryEnricher | null;
  isContextualSummariesEnabled?: () => boolean;
  isDisposed: () => boolean;
  signal: AbortSignal;
  logger: ContextEngineLogger;
  onBatchCommitted: () => void;
}): Promise<{ enrichedCount: number; rateLimited: boolean }> {
  if (
    !input.fileSummaryEnricher ||
    !input.isContextualSummariesEnabled?.() ||
    input.isDisposed() ||
    input.signal.aborted
  ) {
    return { enrichedCount: 0, rateLimited: false };
  }
  const { enrichedCount, rateLimited } = await processFileSummaryEnrichmentQueue({
    store: input.store,
    workspacePath: input.workspacePath,
    enricher: input.fileSummaryEnricher,
    isEnabled: () => Boolean(input.isContextualSummariesEnabled?.()),
    isDisposed: input.isDisposed,
    signal: input.signal,
    logger: input.logger,
    onBatchCommitted: input.onBatchCommitted,
  });
  const currentProvider = input.getProvider();
  if (
    enrichedCount > 0 &&
    currentProvider &&
    currentProvider.modelKey === input.targetModelKey &&
    !input.isDisposed() &&
    !input.signal.aborted
  ) {
    await embedPendingFileVectors({
      store: input.store,
      provider: currentProvider,
      targetModelKey: input.targetModelKey,
      isDisposed: input.isDisposed,
      signal: input.signal,
      logger: input.logger,
      onBatchCommitted: input.onBatchCommitted,
    });
  }
  return { enrichedCount, rateLimited };
}

async function runBackgroundEnrichmentLoop(input: {
  store: ContextSqliteStore;
  workspacePath: string;
  getProvider: () => ContextEmbeddingProvider | null;
  targetModelKey: string;
  fileSummaryEnricher?: ContextFileSummaryEnricher | null;
  isContextualSummariesEnabled?: () => boolean;
  isDisposed: () => boolean;
  signal: AbortSignal;
  logger: ContextEngineLogger;
  onBatchCommitted: () => void;
}): Promise<void> {
  if (
    !input.fileSummaryEnricher ||
    !input.isContextualSummariesEnabled?.() ||
    input.isDisposed() ||
    input.signal.aborted
  ) {
    return;
  }

  // 启动后短暂停顿，让首轮确定性向量、文件索引与用户即时消息优先拿到网关并发额度。
  await waitBackoff(ENRICH_INITIAL_DELAY_MS, input.signal);

  for (let round = 0; round < MAX_ENRICH_ROUNDS_PER_CYCLE; round += 1) {
    if (input.isDisposed() || input.signal.aborted) break;
    const activeProvider = input.getProvider();
    if (!activeProvider || activeProvider.modelKey !== input.targetModelKey) break;

    const { enrichedCount, rateLimited } = await runEnrichmentMicroPass(input);
    if (rateLimited || enrichedCount === 0) break;

    if (round + 1 < MAX_ENRICH_ROUNDS_PER_CYCLE) {
      await waitBackoff(ENRICH_ROUND_INTERVAL_MS, input.signal);
    }
  }
}

/**
 * 异步增量双粒度向量化管线（文件摘要粗粒度 + 富元数据 AST 切片细粒度）：
 *
 * 1. 先以确定性结构摘要快速建好 `file_vectors`，几秒内启用文件级架构语义召回；
 * 2. 切片向量化（4 路并发 + 64K 字符包）全速直通，不再被 AI 摘要同步阻塞；
 * 3. AI 双语职责摘要在独立并行低并发后台循环（concurrency=1 + 429 熔断冷却）运行，
 *    产出批后异步重刷 `file_vectors`，与切片流与聊天主路径互不干扰。
 */
export async function processVectorQueue(input: {
  store: ContextSqliteStore;
  workspacePath: string;
  getProvider: () => ContextEmbeddingProvider | null;
  fileSummaryEnricher?: ContextFileSummaryEnricher | null;
  isContextualSummariesEnabled?: () => boolean;
  isDisposed: () => boolean;
  signal: AbortSignal;
  logger: ContextEngineLogger;
  onBatchCommitted: () => void;
}): Promise<void> {
  ensureStructuralFileSummaries(input.store, input.isDisposed);

  const initialProvider = input.getProvider();
  if (!initialProvider) return;
  const targetModelKey = initialProvider.modelKey;

  await embedPendingFileVectors({
    store: input.store,
    provider: initialProvider,
    targetModelKey,
    isDisposed: input.isDisposed,
    signal: input.signal,
    logger: input.logger,
    onBatchCommitted: input.onBatchCommitted,
  });

  const runChunkVectors = async (): Promise<void> => {
    const skippedChunkIds = new Set<string>();
    let chunkRounds = 0;
    let loggedBatchWarn = false;

    while (!input.isDisposed() && !input.signal.aborted) {
      const activeProvider = input.getProvider();
      if (!activeProvider || activeProvider.modelKey !== targetModelKey) return;

      const roundRows = listPendingVectorChunks(
        input.store,
        targetModelKey,
        VECTOR_BATCH_SIZE * VECTOR_CONCURRENCY,
        skippedChunkIds,
      );
      if (roundRows.length === 0) break;

      const batches = packTextBatches(
        roundRows,
        (row) => formatChunkEmbeddingText(row),
        VECTOR_BATCH_SIZE,
        MAX_BATCH_EMBED_CHARS,
      ).map((packed) => packed.map((p) => p.item));
      if (batches.length === 0) break;

      const batchResults = await Promise.all(
        batches.map(async (batch) => {
          const texts = batch.map((row) => formatChunkEmbeddingText(row));
          try {
            const embeddings = await embedWithRetry(activeProvider, texts, input.signal);
            return { batch, embeddings, authFailed: false };
          } catch (error) {
            if (input.signal.aborted) return { batch, embeddings: null, authFailed: false };
            if (isNonRecoverableAuthError(error)) {
              input.logger.warn("context-engine: vector queue stopped due to auth error", {
                error: error instanceof Error ? error.message : String(error),
              });
              return { batch, embeddings: null, authFailed: true };
            }
            // 整批失败时逐条降级并截断超长文本，隔离单条畸形/超限分片，避免卡死剩余数万分片。
            if (!loggedBatchWarn) {
              loggedBatchWarn = true;
              input.logger.warn(
                "context-engine: chunk embedding batch degraded to per-chunk fallback",
                {
                  error: error instanceof Error ? error.message : String(error),
                },
              );
            }
            const singleEmbeddings: Float32Array[] = [];
            for (const row of batch) {
              if (input.isDisposed() || input.signal.aborted) break;
              try {
                const compact = formatChunkEmbeddingText(row, FALLBACK_COMPACT_EMBED_CHARS);
                const [singleVec] = await activeProvider.embed([compact], "document", input.signal);
                singleEmbeddings.push(singleVec ?? new Float32Array(0));
              } catch (singleErr) {
                if (isNonRecoverableAuthError(singleErr)) {
                  return { batch, embeddings: null, authFailed: true };
                }
                skippedChunkIds.add(row.id);
                singleEmbeddings.push(new Float32Array(0));
              }
            }
            return { batch, embeddings: singleEmbeddings, authFailed: false };
          }
        }),
      );

      if (batchResults.some((r) => r.authFailed)) return;
      if (input.isDisposed() || input.signal.aborted) return;

      const toWrite: Array<{
        chunkId: string;
        contentHash: string;
        dims: number;
        scale: number;
        binary: Uint8Array;
        int8: Uint8Array;
      }> = [];
      for (const res of batchResults) {
        if (!res.embeddings) continue;
        for (let i = 0; i < res.batch.length; i += 1) {
          const chunk = res.batch[i]!;
          const vec = res.embeddings[i];
          if (!vec || vec.length === 0) {
            skippedChunkIds.add(chunk.id);
            continue;
          }
          const q = quantizeVector(vec);
          toWrite.push({
            chunkId: chunk.id,
            contentHash: chunk.contentHash,
            dims: q.dims,
            scale: q.scale,
            binary: q.binary,
            int8: q.int8,
          });
        }
      }

      if (toWrite.length > 0) {
        input.store.upsertVectorsInTransaction(targetModelKey, toWrite);
        input.onBatchCommitted();
      }

      chunkRounds += 1;
      if (chunkRounds % WAL_CHECKPOINT_INTERVAL_ROUNDS === 0) {
        input.store.checkpointWal("PASSIVE");
      }
    }
  };

  await Promise.all([runChunkVectors(), runBackgroundEnrichmentLoop({ ...input, targetModelKey })]);
}
