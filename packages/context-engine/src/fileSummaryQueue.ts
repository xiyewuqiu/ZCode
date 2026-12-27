import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { mapLimit } from "./async.js";
import type {
  ContextEngineLogger,
  ContextFileSummaryEnricher,
  ContextSymbol,
} from "./contract.js";
import { withModelTimeout } from "./embeddingClient.js";
import type { ContextLanguage } from "./languages.js";
import { listFilesMissingSummary, listPendingFileSummaryEnrichments } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";

const STRUCTURAL_BATCH_LIMIT = 200;
const ENRICH_MAX_PER_CYCLE = 8;
const ENRICH_CONCURRENCY = 1;
const ENRICH_INITIAL_DELAY_MS = 1_200;
const ENRICH_ROUND_INTERVAL_MS = 250;
const ENRICH_TIMEOUT_MS = 18_000;
const ENRICH_RATE_LIMIT_COOLDOWN_MS = 60_000;
/**
 * 限流退避上限。
 *
 * 修复原因：原先冷却时间固定 60 秒。实测用户日志里两天出现 27 次
 * 「file summary enrichment rate-limited」，说明上游是持续限流而不是偶发——
 * 固定 60 秒等于每轮都重撞一次，既白烧请求也把日志刷满。
 * 连续限流时按 60s → 2min → 4min → 5min 递增，成功一轮后清零。
 */
const ENRICH_RATE_LIMIT_MAX_COOLDOWN_MS = 5 * 60_000;
const MAX_SUMMARY_CHARS = 500;

// 冷却只归发起请求的增强器。不能让旧配置的限流连坐替换后的实例，也不保留其凭据闭包。
const rateLimitByStore = new WeakMap<ContextSqliteStore, {
  owner: WeakRef<ContextFileSummaryEnricher>;
  until: number;
  streak: number;
}>();

export function isRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(?:HTTP\s*)?429\b|rate[_ -]?limit|too many requests|concurrent requests/iu.test(msg);
}

export interface FileSummaryEnrichmentCycleResult {
  enrichedCount: number;
  rateLimited: boolean;
  /** 已成功的行仍可提交，但本轮不能再派发下一批未必响应取消的模型请求。 */
  timedOut?: boolean;
}

export function hashFileSummaryText(summary: string): string {
  return createHash("sha256").update(summary).digest("hex").slice(0, 16);
}

/**
 * 构建确定性零成本文件摘要，供文件级语义向量与精排文档共用。
 */
export function buildDeterministicFileSummary(input: {
  filePath: string;
  language: ContextLanguage | null;
  imports: readonly string[];
  symbols: readonly ContextSymbol[];
  firstChunkContent: string;
}): string {
  const exported = input.symbols
    .filter((s) => s.exported && s.kind !== "import" && s.kind !== "export")
    .slice(0, 10)
    .map((s) => (s.containerName ? `${s.containerName}.${s.name}` : s.name));
  const topSyms =
    exported.length > 0
      ? exported
      : input.symbols
          .filter((s) => s.kind !== "import" && s.kind !== "export")
          .slice(0, 8)
          .map((s) => (s.containerName ? `${s.containerName}.${s.name}` : s.name));
  const importsText = input.imports.slice(0, 8).join(", ");
  const leadComment = extractLeadingSummaryLine(input.firstChunkContent);

  const lines = [
    `File: ${input.filePath}${input.language ? ` (${input.language})` : ""}`,
    importsText ? `Imports: ${importsText}` : null,
    topSyms.length > 0 ? `Symbols: ${topSyms.join(", ")}` : null,
    leadComment ? `Note: ${leadComment}` : null,
  ].filter((l): l is string => Boolean(l));

  return lines.join("\n").slice(0, MAX_SUMMARY_CHARS);
}

/**
 * 第一阶段（秒级零网开销）：确保已入库文件都有确定性结构摘要。
 */
export function ensureStructuralFileSummaries(
  store: ContextSqliteStore,
  isDisposed: () => boolean,
): number {
  let created = 0;
  while (!isDisposed()) {
    const missing = listFilesMissingSummary(store, STRUCTURAL_BATCH_LIMIT);
    if (missing.length === 0) break;
    const entries = missing.map((item) => {
      const summary = buildDeterministicFileSummary(item);
      return {
        filePath: item.filePath,
        fileSha256: item.fileSha256,
        summary,
        summaryHash: hashFileSummaryText(summary),
        enriched: false,
      };
    });
    if (isDisposed()) break;
    // 等待 SQLite 写锁时也可能被另一 Host 抢代；以事务内实际命中数为准，零进展即退出。
    const written = store.upsertFileSummariesInTransaction(entries, () => !isDisposed());
    created += written;
    if (written === 0 || missing.length < STRUCTURAL_BATCH_LIMIT) break;
  }
  return created;
}

/**
 * 第二阶段（低并发限额 + 429 熔断）：用用户快模型给高优先级核心源码文件补充双语职责摘要，
 * 完成后由调用方仅重新嵌入 summary_hash 发生变化的 `file_vectors` 行。
 */
export async function processFileSummaryEnrichmentQueue(input: {
  store: ContextSqliteStore;
  workspacePath: string;
  enricher: ContextFileSummaryEnricher | null | undefined;
  isEnabled: () => boolean;
  isDisposed: () => boolean;
  signal: AbortSignal;
  logger: ContextEngineLogger;
  onBatchCommitted: () => void;
  /** 仅同一轮向量任务的多个摘要批次共用；文件变化后可重新尝试。 */
  attempted?: Map<string, string>;
}): Promise<FileSummaryEnrichmentCycleResult> {
  const { enricher } = input;
  const isStopped = () => input.signal.aborted || input.enricher !== enricher || input.isDisposed() || !input.isEnabled();
  if (!enricher || isStopped()) {
    return { enrichedCount: 0, rateLimited: false };
  }

  const previous = rateLimitByStore.get(input.store);
  const cooldown = previous?.owner.deref() === enricher ? previous : undefined;
  if (cooldown && Date.now() < cooldown.until) {
    return { enrichedCount: 0, rateLimited: true };
  }

  // 失败行仍排在候选队首；同轮跳过已请求的文件版本，不能因为别的文件成功就反复重试它。
  const candidates = listPendingFileSummaryEnrichments(
    input.store,
    ENRICH_MAX_PER_CYCLE + (input.attempted?.size ?? 0),
  )
    .filter((row) => input.attempted?.get(row.filePath) !== row.fileSha256)
    .slice(0, ENRICH_MAX_PER_CYCLE);
  if (candidates.length === 0 || isStopped()) return { enrichedCount: 0, rateLimited: false };

  // 后台多轮补算只在有候选时才给其他请求让路。空队列和冷却期若也先等 1.2 秒，
  // 每次检索都会平白延长 vectorIndexing，最后一批之后还会多挂一个轮间定时器。
  if (input.attempted) {
    const delayMs = input.attempted.size ? ENRICH_ROUND_INTERVAL_MS : ENRICH_INITIAL_DELAY_MS;
    try {
      await delay(delayMs, undefined, { signal: input.signal });
    } catch (error) {
      if (!input.signal.aborted) throw error;
      return { enrichedCount: 0, rateLimited: false };
    }
    if (isStopped()) return { enrichedCount: 0, rateLimited: false };
  }

  let rateLimited = false;
  let timedOut = false;
  const cycleAbort = new AbortController();
  const cycleSignal = AbortSignal.any([input.signal, cycleAbort.signal]);
  const outcomes = await mapLimit(candidates, ENRICH_CONCURRENCY, async (row) => {
    if (cycleSignal.aborted || isStopped()) return null;
    input.attempted?.set(row.filePath, row.fileSha256);
    try {
      // 只传 signal 无法结束对不响应取消的自定义增强器的等待，删除索引会卡在排空队列。
      // 限时边界只包模型请求，迟到响应拿不到后续的写库与冷却更新逻辑。
      const raw = await withModelTimeout(ENRICH_TIMEOUT_MS, cycleSignal, (signal) =>
        enricher({
          workspacePath: input.workspacePath,
          filePath: row.filePath,
          language: row.language,
          imports: [...row.imports],
          exports: [...row.exports],
          excerpt: row.excerpt,
          signal,
        }),
      );
      if (cycleSignal.aborted || isStopped()) return null;
      const cleaned = raw?.trim().replace(/\s+/gu, " ");
      if (!cleaned) return null;
      const exportsSuffix =
        row.exports.length > 0 ? `\nExports: ${row.exports.slice(0, 8).join("; ")}` : "";
      const combined = `File: ${row.filePath}\n${cleaned}${exportsSuffix}`.slice(
        0,
        MAX_SUMMARY_CHARS,
      );
      return {
        filePath: row.filePath,
        fileSha256: row.fileSha256,
        summary: combined,
        summaryHash: hashFileSummaryText(combined),
        enriched: true,
      };
    } catch (error) {
      // 旧请求的失败也不能给继续后的新一代设置冷却。
      if (cycleSignal.aborted || isStopped()) return null;
      if (isRateLimitError(error)) {
        rateLimited = true;
        const streak = (cooldown?.streak ?? 0) + 1;
        // 60s → 120s → 240s → 300s（封顶）。持续限流时不至于每轮都重撞。
        const cooldownMs = Math.min(
          ENRICH_RATE_LIMIT_COOLDOWN_MS * 2 ** (streak - 1),
          ENRICH_RATE_LIMIT_MAX_COOLDOWN_MS,
        );
        rateLimitByStore.set(input.store, { owner: new WeakRef(enricher), until: Date.now() + cooldownMs, streak });
        cycleAbort.abort(error);
        // 只在首次限流时 warn：连续限流是同一次故障的延续，逐轮重复只会刷满日志。
        if (streak === 1) {
          input.logger.warn("context-engine: file summary enrichment rate-limited; cooling down", {
            filePath: row.filePath,
            cooldownMs,
            error: error instanceof Error ? error.message : String(error),
          });
        } else {
          input.logger.debug("context-engine: file summary enrichment still rate-limited", {
            filePath: row.filePath,
            cooldownMs,
            streak,
          });
        }
        return null;
      }
      // 超时只能解除本地等待，忽略信号的上游仍在执行。停止本批派发，不能把串行队列
      // 变成八个悬挂请求；此前已拿到的有效结果照常提交，超时不计作 429。
      if (error instanceof Error && error.name === "TimeoutError") {
        timedOut = true;
        cycleAbort.abort(error);
      }
      input.logger.debug("context-engine: file summary enrichment skipped", {
        filePath: row.filePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  });

  if (isStopped()) return { enrichedCount: 0, rateLimited };
  const valid = outcomes.filter((o): o is NonNullable<typeof o> => o !== null);
  if (valid.length === 0) return { enrichedCount: 0, rateLimited };

  // 等待模型期间文件可能被重建，或另一 Host 已完成增强；只认事务内复核后真正写入的行。
  const enrichedCount = input.store.upsertFileSummariesInTransaction(valid, () => !isStopped());
  if (enrichedCount > 0 && !isStopped()) {
    // 同一轮先成功后 429 时，已完成的结果可以提交，但不能清掉刚触发的退避。
    if (cooldown && !rateLimited && rateLimitByStore.get(input.store) === cooldown) {
      rateLimitByStore.delete(input.store);
    }
    input.onBatchCommitted();
  }
  return { enrichedCount, rateLimited, ...(timedOut ? { timedOut: true } : {}) };
}

function extractLeadingSummaryLine(source: string): string | null {
  const lines = source.split(/\r?\n/u).slice(0, 20);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line === "/**" || line === "/*" || line === "*/") continue;
    if (
      line.startsWith("*") ||
      line.startsWith("//") ||
      line.startsWith("#") ||
      line.startsWith("///")
    ) {
      const stripped = line.replace(/^(\/\*\*?|\*\/?|\*|\/\/\/?|#)\s*/u, "").trim();
      if (stripped.length >= 6 && !/^eslint|^oxlint|^@ts-|^!/u.test(stripped)) {
        return stripped.slice(0, 140);
      }
    }
  }
  return null;
}
