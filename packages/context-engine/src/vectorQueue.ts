import { setTimeout as delay } from "node:timers/promises";
import { mapLimit, yieldToEventLoop } from "./async.js";
import type {
  ContextEmbeddingProvider,
  ContextEngineLogger,
  ContextFileSummaryEnricher,
} from "./contract.js";
import {
  chunkEmbeddingText,
  EmbeddingResponseError,
  packEmbeddingBatches,
  sanitizeContextTextInput,
  snapshotEmbeddingBatch,
  withModelTimeout,
} from "./embeddingClient.js";
import {
  ensureStructuralFileSummaries,
  isRateLimitError,
  processFileSummaryEnrichmentQueue,
} from "./fileSummaryQueue.js";
import { quantizeVector, type QuantizedVectorPayload } from "./quantizedVectors.js";
import {
  listPendingFileVectorIds,
  listPendingFileVectors,
  listPendingVectorChunkIds,
  listPendingVectorChunks,
} from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";

const VECTOR_BATCH_SIZE = 24;
const VECTOR_CONCURRENCY = 4;
// 与内置 HTTP provider 的整批请求预算一致，后台索引不套用交互查询的短时限。
const BACKGROUND_EMBED_TIMEOUT_MS = 25_000;
const MAX_EMBED_TEXT_CHARS = 12_000;
const FALLBACK_COMPACT_EMBED_CHARS = 6_000;
const MAX_ENRICH_ROUNDS_PER_CYCLE = 6;
const WAL_CHECKPOINT_INTERVAL_ROUNDS = 20;
const TRANSIENT_BACKOFF_MS = [1_000, 2_500, 5_000] as const;
const VECTOR_RATE_LIMIT_COOLDOWN_MS = 60_000;
const VECTOR_RATE_LIMIT_MAX_COOLDOWN_MS = 5 * 60_000;

interface VectorQueueInput {
  store: ContextSqliteStore;
  workspacePath: string;
  getProvider: () => ContextEmbeddingProvider | null;
  fileSummaryEnricher?: ContextFileSummaryEnricher | null;
  isContextualSummariesEnabled?: () => boolean;
  isDisposed: () => boolean;
  signal: AbortSignal;
  logger: ContextEngineLogger;
  onBatchCommitted: () => void;
}

interface VectorRun extends VectorQueueInput {
  provider: ContextEmbeddingProvider;
  targetModelKey: string;
  isStopped: () => boolean;
  attemptedFiles: Map<string, string>;
  dimensions: number | undefined;
  warnedAboutPayload?: boolean;
}

// 文件和切片用的是同一上游；一次故障只计一次退避，不把旧模型的冷却带给新模型。
const vectorCooldownByStore = new WeakMap<
  ContextSqliteStore,
  { provider: WeakRef<ContextEmbeddingProvider>; modelKey: string; until: number; streak: number }
>();

function cooldownFor(run: VectorRun) {
  const cooldown = vectorCooldownByStore.get(run.store);
  // 仅更新凭据也会重建 provider，但不能让旧请求的 401 阻止新凭据生效。
  return cooldown?.modelKey === run.targetModelKey && cooldown.provider.deref() === run.provider
    ? cooldown : undefined;
}

function isCoolingDown(run: VectorRun): boolean {
  return Date.now() < (cooldownFor(run)?.until ?? 0);
}

function pauseVectorBatches(run: VectorRun, error: unknown): void {
  if (run.isStopped() || isCoolingDown(run)) return;
  const streak = (cooldownFor(run)?.streak ?? 0) + 1;
  const cooldownMs = Math.min(
    VECTOR_RATE_LIMIT_COOLDOWN_MS * 2 ** (streak - 1),
    VECTOR_RATE_LIMIT_MAX_COOLDOWN_MS,
  );
  vectorCooldownByStore.set(run.store, {
    provider: new WeakRef(run.provider),
    modelKey: run.targetModelKey,
    until: Date.now() + cooldownMs,
    streak,
  });
  const details = {
    cooldownMs,
    streak,
    error: error instanceof Error ? error.message : String(error),
  };
  if (streak === 1) run.logger.warn("context-engine: vector batches paused", details);
  else run.logger.debug("context-engine: vector batches still paused", details);
}

function isProviderFailure(error: unknown): boolean {
  if (error instanceof EmbeddingResponseError || isRateLimitError(error)) return true;
  if (error instanceof Error && error.name === "TimeoutError") return true;
  const msg = error instanceof Error ? error.message : String(error);
  // 模型名、鉴权或维度配置有误时拆单毫无意义，尤其不能把网关的一次 400 放大成全仓请求。
  return /\bHTTP\s+(?:401|403|404|405)\b/iu.test(msg) ||
    /\b(?:model[_ -]?not[_ -]?found|invalid[_ -]?(?:api[_ -]?key|model)|unsupported[_ -]?model|model does not exist)\b/iu.test(msg);
}

function isDeterministicPayloadError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  // 有的网关用 400 携带并发限额。此时拆成单条只会把一次限流放大成整批请求。
  return /\bHTTP\s+(?:400|413|422)\b/iu.test(msg) && !isProviderFailure(error);
}

async function waitBackoff(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

async function embedDocuments(
  run: VectorRun,
  texts: readonly string[],
): Promise<Float32Array[]> {
  // 只包住模型请求，避免阻塞 dispose。自定义 provider 收到独立数组，不能改掉
  // 本地批次的预期条数或失败后逐条重发的输入；写入前由调用者在模型 catch 外复核库代。
  const vectors = await withModelTimeout(BACKGROUND_EMBED_TIMEOUT_MS, run.signal, (signal) =>
    run.provider.embed([...texts], "document", signal),
  );
  run.signal.throwIfAborted();
  // auto 维度也必须在同一轮文件、切片和逐条回退之间一致，否则补算计数会包含无法检索的行。
  const owned = snapshotEmbeddingBatch(vectors, texts.length, run.dimensions);
  run.dimensions ??= owned[0]!.length;
  return owned;
}

async function embedIndividually(
  run: VectorRun,
  texts: readonly string[],
): Promise<Array<Float32Array | null> | null> {
  // 文件摘要和切片都可能包含单条非法输入。保留失败槽位，避免后一条向量错配到前一行。
  const singles: Array<Float32Array | null> = [];
  for (const text of texts) {
    if (run.isStopped() || isCoolingDown(run)) break;
    const compact = sanitizeContextTextInput(text, FALLBACK_COMPACT_EMBED_CHARS);
    // 同包某一条过长时，先按原文隔离，不能把其余正常切片也截半后当作完整向量缓存。
    // 单条请求已失败过，只有确实能压缩时才允许再发一次。
    const attempts = texts.length > 1 ? [text] : [];
    if (compact && compact !== text) attempts.push(compact);
    let vector: Float32Array | null = null;
    for (const candidate of attempts) {
      if (run.isStopped() || isCoolingDown(run)) break;
      try {
        vector = (await embedDocuments(run, [candidate]))[0]!;
        break;
      } catch (error) {
        if (run.isStopped()) return null;
        if (!isDeterministicPayloadError(error)) {
          pauseVectorBatches(run, error);
          break;
        }
      }
    }
    singles.push(vector);
  }
  return singles;
}

async function embedWithRetry(
  run: VectorRun,
  texts: readonly string[],
): Promise<Array<Float32Array | null> | null> {
  for (let attempt = 0; !run.isStopped() && !isCoolingDown(run); attempt += 1) {
    try {
      return await embedDocuments(run, texts);
    } catch (error) {
      if (run.isStopped() || isCoolingDown(run)) return null;
      if (isDeterministicPayloadError(error)) {
        if (!run.warnedAboutPayload) {
          run.warnedAboutPayload = true;
          run.logger.warn("context-engine: isolating invalid embedding inputs", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return embedIndividually(run, texts);
      }
      const waitMs = TRANSIENT_BACKOFF_MS[attempt];
      // 超时只代表本地停止等待，不能让忽略信号的请求在重试中越积越多。
      if (waitMs === undefined || isProviderFailure(error)) {
        pauseVectorBatches(run, error);
        return null;
      }
      await waitBackoff(waitMs, run.signal);
    }
  }
  return null;
}

function notifyCommitted(run: VectorRun): void {
  if (run.isStopped()) return;
  // 并发批次迟到的成功不能清空另一批刚设置的冷却。
  if (!isCoolingDown(run)) vectorCooldownByStore.delete(run.store);
  run.onBatchCommitted();
}

async function embedPage<T>(
  run: VectorRun,
  rows: readonly T[],
  concurrency: number,
  getText: (row: T) => string,
  commit: (entries: Array<T & QuantizedVectorPayload>, current: () => boolean) => number,
): Promise<void> {
  const batches = packEmbeddingBatches(rows, getText, VECTOR_BATCH_SIZE);
  const pending: Array<T & QuantizedVectorPayload> = [];
  await mapLimit(batches, concurrency, async (batch) => {
    const vectors = await embedWithRetry(run, batch.map(({ text }) => text));
    if (!vectors || run.isStopped()) return null;
    for (const [index, { item }] of batch.entries()) {
      const vector = vectors[index];
      if (vector) pending.push({ ...item, ...quantizeVector(vector) });
    }
    // 同时完成的网络包合并为一次有界事务和一次进度通知；只让出一个微任务，
    // 不等慢包，不跨 await 持有写锁。取消或整批被另一端抢先补齐时不报假进度。
    await Promise.resolve();
    if (!pending.length || run.isStopped()) return null;
    const written = commit(pending.splice(0), () => !run.isStopped());
    if (written > 0) notifyCommitted(run);
    return written;
  });
}

async function embedPendingFileVectors(run: VectorRun, concurrency: number): Promise<void> {
  if (run.isStopped() || isCoolingDown(run)) return;
  const ids = listPendingFileVectorIds(run.store, run.targetModelKey);
  const pageSize = VECTOR_BATCH_SIZE * concurrency;
  for (let start = 0; start < ids.length; start += pageSize) {
    if (run.isStopped() || isCoolingDown(run)) return;
    const rows = listPendingFileVectors(run.store, run.targetModelKey, ids.slice(start, start + pageSize))
      .filter((row) => run.attemptedFiles.get(row.filePath) !== row.summaryHash);
    for (const row of rows) run.attemptedFiles.set(row.filePath, row.summaryHash);
    await embedPage(run, rows, concurrency,
      (row) => sanitizeContextTextInput(row.summary, MAX_EMBED_TEXT_CHARS),
      (entries, current) => run.store.upsertFileVectorsInTransaction(run.targetModelKey, entries, current),
    );
    // 空页也要让出事件循环：另一连接可能已补齐大批行，但不能因此漏掉后面的缺口。
    if (!run.isStopped() && start + pageSize < ids.length) await yieldToEventLoop();
  }
}

async function runBackgroundEnrichmentLoop(run: VectorRun): Promise<void> {
  const isEnabled = () => Boolean(run.isContextualSummariesEnabled?.());
  if (run.isStopped() || !run.fileSummaryEnricher || !isEnabled()) return;

  const attempted = new Map<string, string>();
  for (let round = 0; round < MAX_ENRICH_ROUNDS_PER_CYCLE; round += 1) {
    if (run.isStopped() || !isEnabled()) return;
    const { enrichedCount, rateLimited, timedOut } = await processFileSummaryEnrichmentQueue({
      ...run,
      attempted,
      enricher: run.fileSummaryEnricher,
      isEnabled,
      isDisposed: run.isStopped,
    });
    if (run.isStopped() || !isEnabled() || enrichedCount === 0) return;
    await embedPendingFileVectors(run, 1);
    if (run.isStopped() || !isEnabled() || rateLimited || timedOut) return;
  }
}

async function runChunkVectors(run: VectorRun, concurrency: number): Promise<void> {
  if (run.isStopped() || isCoolingDown(run)) return;
  const ids = listPendingVectorChunkIds(run.store, run.targetModelKey);
  const pageSize = VECTOR_BATCH_SIZE * concurrency;
  let chunkRounds = 0;
  for (let start = 0; start < ids.length; start += pageSize) {
    if (run.isStopped() || isCoolingDown(run)) return;
    const rows = listPendingVectorChunks(run.store, run.targetModelKey, ids.slice(start, start + pageSize));
    await embedPage(run, rows, concurrency,
      (row) => chunkEmbeddingText(row.filePath, row.content),
      (entries, current) => run.store.upsertVectorsInTransaction(
        run.targetModelKey,
        entries.map(({ id, contentHash, dims, scale, binary, int8 }) => ({
          chunkId: id, contentHash, dims, scale, binary, int8,
        })),
        current,
      ),
    );
    if (run.isStopped()) return;
    if (++chunkRounds % WAL_CHECKPOINT_INTERVAL_ROUNDS === 0) run.store.checkpointWal("PASSIVE");
    if (!rows.length) await yieldToEventLoop();
  }
}

async function releaseQueueOnAbort(
  work: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    // 让调用方立即归还 owner；迟到工作仍由自身的 isStopped/事务 guard 收尾，不能丢掉拒绝。
    void work.catch(() => undefined);
    return;
  }

  const released = Promise.withResolvers<void>();
  const onAbort = () => released.resolve();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([work, released.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    // race 在取消分支已经放行，但不能留下无观察的队列拒绝。
    void work.catch(() => undefined);
  }
}

async function runVectorQueue(input: VectorQueueInput): Promise<void> {
  if (input.signal.aborted || input.isDisposed()) return;
  const provider = input.getProvider();
  const targetModelKey = provider?.modelKey;
  const dimensions = provider?.dimensions;
  const stopSiblings = new AbortController();
  const signal = AbortSignal.any([input.signal, stopSiblings.signal]);
  // 与检索侧对齐：固定请求实例、原始键和配置维度。配置代信号还负责区分 A → B → A；
  // 自定义 provider 就地换键或维度时，也不能给前一批写回、设置冷却或发布进度。
  const isStopped = () =>
    signal.aborted || input.isDisposed() || input.getProvider() !== provider ||
    provider?.modelKey !== targetModelKey || provider?.dimensions !== dimensions;
  ensureStructuralFileSummaries(input.store, isStopped);
  if (
    !provider || typeof targetModelKey !== "string" || !targetModelKey.trim() ||
    (dimensions !== undefined && (!Number.isSafeInteger(dimensions) || dimensions <= 0)) || isStopped()
  ) return;

  const run: VectorRun = {
    ...input, signal, isStopped, provider, targetModelKey, dimensions, attemptedFiles: new Map(),
  };
  const tasks: Promise<void>[] = [];
  try {
    await embedPendingFileVectors(run, VECTOR_CONCURRENCY);
    if (isStopped()) return;
    // 增强摘要回填也走同一个 embedding provider，给它预留一条并发，不能变成 4 + 1。
    const canEnrich = run.fileSummaryEnricher && run.isContextualSummariesEnabled?.();
    tasks.push(runChunkVectors(run, canEnrich ? VECTOR_CONCURRENCY - 1 : VECTOR_CONCURRENCY));
    if (canEnrich) tasks.push(runBackgroundEnrichmentLoop(run));
    await Promise.all(tasks);
  } catch (error) {
    // Promise.all 首错即返回；若不收齐另一支，indexer 会在旧任务仍能落库时释放 owner。
    stopSiblings.abort();
    await Promise.allSettled(tasks);
    throw error;
  }
}

/** 确定性文件摘要优先，随后并行处理切片和低并发 AI 摘要；调度与运行代归 indexer。 */
export async function processVectorQueue(input: VectorQueueInput): Promise<void> {
  if (input.signal.aborted || input.isDisposed()) return;
  // 取消是队列 owner 的释放线性化点，不要求自定义 provider 先响应 AbortSignal。
  await releaseQueueOnAbort(runVectorQueue(input), input.signal);
}
