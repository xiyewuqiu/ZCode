import { createHash } from "node:crypto";
import { mapLimit } from "./async.js";
import type {
  ContextEngineLogger,
  ContextFileSummaryEnricher,
  ContextSymbol,
} from "./contract.js";
import type { ContextLanguage } from "./languages.js";
import { listFilesMissingSummary, listPendingFileSummaryEnrichments } from "./sqliteQueries.js";
import type { ContextSqliteStore } from "./sqliteStore.js";

const STRUCTURAL_BATCH_LIMIT = 200;
const ENRICH_MAX_PER_CYCLE = 8;
const ENRICH_CONCURRENCY = 1;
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

const rateLimitCooldownByStore = new WeakMap<ContextSqliteStore, number>();
/** 连续限流次数；用于计算退避时长，成功一轮后清零。 */
const rateLimitStreakByStore = new WeakMap<ContextSqliteStore, number>();

export function isRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(?:HTTP\s*)?429\b|rate[_ -]?limit|too many requests|concurrent requests/iu.test(msg);
}

export interface FileSummaryEnrichmentCycleResult {
  enrichedCount: number;
  rateLimited: boolean;
}

export function hashFileSummaryText(summary: string): string {
  return createHash("sha256").update(summary).digest("hex").slice(0, 16);
}

/**
 * 构建确定性零成本文件摘要（供文件级语义向量与切片上下文头共用）。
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
    store.upsertFileSummariesInTransaction(entries);
    created += entries.length;
    if (missing.length < STRUCTURAL_BATCH_LIMIT) break;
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
}): Promise<FileSummaryEnrichmentCycleResult> {
  if (!input.enricher || !input.isEnabled() || input.isDisposed() || input.signal.aborted) {
    return { enrichedCount: 0, rateLimited: false };
  }

  const cooldownUntil = rateLimitCooldownByStore.get(input.store) ?? 0;
  if (Date.now() < cooldownUntil) {
    return { enrichedCount: 0, rateLimited: true };
  }

  const candidates = listPendingFileSummaryEnrichments(input.store, ENRICH_MAX_PER_CYCLE);
  if (candidates.length === 0) return { enrichedCount: 0, rateLimited: false };

  let enrichedCount = 0;
  let rateLimited = false;
  const cycleAbort = new AbortController();
  const outcomes = await mapLimit(candidates, ENRICH_CONCURRENCY, async (row) => {
    if (rateLimited || !input.isEnabled() || input.isDisposed() || input.signal.aborted) {
      return null;
    }
    const reqSignal = AbortSignal.any([
      input.signal,
      cycleAbort.signal,
      AbortSignal.timeout(ENRICH_TIMEOUT_MS),
    ]);
    try {
      const raw = await input.enricher!({
        workspacePath: input.workspacePath,
        filePath: row.filePath,
        // v3：`ContextLanguage` 已在契约层统一转出（18 种），这里不再需要收窄。
        language: row.language,
        imports: row.imports,
        exports: row.exports,
        excerpt: row.excerpt,
        signal: reqSignal,
      });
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
      if (isRateLimitError(error)) {
        rateLimited = true;
        const streak = (rateLimitStreakByStore.get(input.store) ?? 0) + 1;
        rateLimitStreakByStore.set(input.store, streak);
        // 60s → 120s → 240s → 300s（封顶）。持续限流时不至于每轮都重撞。
        const cooldownMs = Math.min(
          ENRICH_RATE_LIMIT_COOLDOWN_MS * 2 ** (streak - 1),
          ENRICH_RATE_LIMIT_MAX_COOLDOWN_MS,
        );
        rateLimitCooldownByStore.set(input.store, Date.now() + cooldownMs);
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
      if (!input.signal.aborted && !cycleAbort.signal.aborted) {
        input.logger.debug("context-engine: file summary enrichment skipped", {
          filePath: row.filePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    }
  });

  if (input.isDisposed() || input.signal.aborted) {
    return { enrichedCount: 0, rateLimited };
  }
  const valid = outcomes.filter((o): o is NonNullable<typeof o> => o !== null);
  if (valid.length > 0) {
    input.store.upsertFileSummariesInTransaction(valid);
    enrichedCount = valid.length;
    input.onBatchCommitted();
    // 本轮取到了结果说明上游已恢复，退避计数清零。
    rateLimitStreakByStore.delete(input.store);
  }
  return { enrichedCount, rateLimited };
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
