import { randomUUID } from "node:crypto";
import { requireOneChange, type ContextSqliteStore } from "../sqliteStore.js";
import type { TermFrequency } from "../tokenizer.js";
import { buildCochangeEdges } from "./cochange.js";
import type { StoredLineageCommit } from "./types.js";

/**
 * Git Lineage SQLite 持久化层（与代码索引共享 context-v2.sqlite，原子写入且无 8MB JSON 限制）。
 */

const REVISION_KEY = "lineage_revision";
const FILE_COUNTS_KEY = "lineage_file_counts";

export interface LineageSnapshotFromStore {
  commits: StoredLineageCommit[];
  skipped: string[];
  generatedAt: number;
}

type VersionedSnapshot = LineageSnapshotFromStore & { revision: string | null };

interface SnapshotGuard {
  expectedRevision: string | null;
  previous: ReadonlyMap<string, StoredLineageCommit>;
  isCurrent: () => boolean;
}

export function readLineageRevision(store: ContextSqliteStore): string | null {
  return store.getMeta(REVISION_KEY);
}

export function readLineageFromStore(store: ContextSqliteStore): VersionedSnapshot {
  // 同一份 WAL 读快照内读取提交、过滤表与版本；不能让旧数据带着新版本通过写入复核。
  return store.readSnapshot(() => readSnapshot(store));
}

function readSnapshot(store: ContextSqliteStore): VersionedSnapshot {
  const rows = store.db
    .prepare(
      `SELECT sha, short_sha, author, authored_at, subject, body, intent, summary,
              modules_json, files_json, symbols_json, edge_cases_json, excerpt, terms_json, length, enriched
       FROM lineage_commits
       ORDER BY authored_at DESC
       LIMIT 200`,
    )
    .all() as Array<{
    sha: string;
    short_sha: string;
    author: string;
    authored_at: number;
    subject: string;
    body: string;
    intent: string;
    summary: string;
    modules_json: string;
    files_json: string;
    symbols_json: string;
    edge_cases_json: string;
    excerpt: string;
    terms_json: string;
    length: number;
    enriched: number;
  }>;

  const skippedRows = store.db.prepare("SELECT sha FROM lineage_skipped LIMIT 400").all() as Array<{
    sha: string;
  }>;

  const generatedAtStr = store.getMeta("lineage_generated_at");
  const generatedAt = generatedAtStr ? Number(generatedAtStr) : 0;
  const fileCounts = readFileCounts(store.getMeta(FILE_COUNTS_KEY));

  return {
    revision: readLineageRevision(store),
    commits: rows.map((row) => ({
      sha: row.sha,
      shortSha: row.short_sha,
      author: row.author,
      authoredAt: row.authored_at,
      subject: row.subject,
      body: row.body,
      intent: row.intent,
      summary: row.summary,
      modules: parseStringArray(row.modules_json),
      files: parseStringArray(row.files_json),
      ...(fileCounts.has(row.sha) ? { fileCount: fileCounts.get(row.sha)! } : {}),
      symbols: parseStringArray(row.symbols_json),
      edgeCases: parseStringArray(row.edge_cases_json),
      excerpt: row.excerpt,
      terms: parseTerms(row.terms_json),
      length: row.length,
      enriched: row.enriched === 1,
    })),
    skipped: skippedRows.map((r) => r.sha),
    generatedAt: Number.isFinite(generatedAt) ? generatedAt : 0,
  };
}

export function writeLineageToStore(
  store: ContextSqliteStore,
  commits: readonly StoredLineageCommit[],
  skipped: readonly string[],
): void;
export function writeLineageToStore(
  store: ContextSqliteStore,
  commits: readonly StoredLineageCommit[],
  skipped: readonly string[],
  guard: SnapshotGuard,
): string | null;
export function writeLineageToStore(
  store: ContextSqliteStore,
  commits: readonly StoredLineageCommit[],
  skipped: readonly string[],
  guard?: SnapshotGuard,
): string | null | void {
  // 返回 revision 就表示已提交。外层保存点仍能回滚，不能据此更新历史队列的内存快照。
  if (guard && store.db.isTransaction) throw new Error("context-engine: lineage publication requires its own transaction");
  if (guard && (!guard.isCurrent() || readLineageRevision(store) !== guard.expectedRevision)) return null;
  const now = Date.now();
  const boundedCommits = commits.slice(0, 200);
  const boundedSkipped = new Set(skipped.slice(0, 400));
  // 组合和排序与数据库无关，不能占用代码批次共用的写锁。
  const cochange = buildCochangeEdges(boundedCommits, now);
  const revision = randomUUID();
  return store.runTransaction(() => {
    // data_version 也受文件/向量批次影响，毫秒时间戳则会重号。历史只比较自己的快照代，
    // 且必须先拿写锁，避免等待期间另一个 Host 已发布新分支或新摘要。
    if (guard && readLineageRevision(store) !== guard.expectedRevision) return null;
    store.db.prepare("DELETE FROM lineage_commits WHERE sha NOT IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(boundedCommits.map((commit) => commit.sha)));
    store.db.exec("DELETE FROM lineage_skipped;");

    const insertCommit = store.db.prepare(
      `INSERT OR REPLACE INTO lineage_commits(
         sha, short_sha, author, authored_at, subject, body, intent, summary,
         modules_json, files_json, symbols_json, edge_cases_json, excerpt, terms_json, length, enriched
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of boundedCommits) {
      // 同一代按 SHA 复用的对象不可变；只写新提交或刚增强过的行。
      if (guard?.previous.get(c.sha) === c) continue;
      requireOneChange(insertCommit.run(
        c.sha,
        c.shortSha,
        c.author,
        c.authoredAt,
        c.subject,
        c.body.slice(0, 4_000),
        c.intent,
        c.summary,
        JSON.stringify(c.modules),
        JSON.stringify(c.files),
        JSON.stringify(c.symbols),
        JSON.stringify(c.edgeCases),
        c.excerpt.slice(0, 4_000),
        JSON.stringify(c.terms),
        c.length,
        c.enriched ? 1 : 0,
      ), "lineage_commits");
    }

    const insertSkipped = store.db.prepare("INSERT INTO lineage_skipped(sha) VALUES(?)");
    for (const sha of boundedSkipped) {
      requireOneChange(insertSkipped.run(sha), "lineage_skipped");
    }

    store.db.exec("DELETE FROM cochange_edges;");
    const insertCochange = store.db.prepare(
      `INSERT INTO cochange_edges(file_a, file_b, weight, commit_count, last_authored_at)
       VALUES(?, ?, ?, ?, ?)`,
    );
    for (const edge of cochange) {
      requireOneChange(insertCochange.run(
        edge.fileA,
        edge.fileB,
        edge.weight,
        edge.commitCount,
        edge.lastAuthoredAt,
      ), "cochange_edges");
    }

    // 旧表仅有关键文件列表。原始规模随同一窗口落在 meta，冷启动后再次增强也不会造出批量共变边。
    store.setMeta(FILE_COUNTS_KEY, JSON.stringify(Object.fromEntries(boundedCommits.map((c) => [c.sha, c.fileCount]))));
    store.setMeta("lineage_generated_at", String(now));
    store.setMeta(REVISION_KEY, revision);
    // 复用行可能丢失，DELETE 也可能被触发器静默跳过；不能发布与内存窗口不一致的 revision。
    const actual = store.db.prepare(`SELECT
      (SELECT COUNT(*) FROM lineage_commits) AS commits,
      (SELECT COUNT(*) FROM lineage_skipped) AS skipped,
      (SELECT COUNT(*) FROM cochange_edges) AS edges`).get();
    if (actual?.commits !== boundedCommits.length || actual.skipped !== boundedSkipped.size ||
        actual.edges !== cochange.length || readLineageRevision(store) !== revision) {
      throw new Error("context-engine: inconsistent lineage snapshot");
    }
    return guard ? revision : undefined;
  }, guard?.isCurrent);
}

function readFileCounts(raw: string | null): Map<string, number> {
  const counts = new Map<string, number>();
  if (!raw) return counts;
  const parsed: unknown = JSON.parse(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [sha, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) counts.set(sha, value);
    }
  }
  return counts;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseTerms(raw: string): TermFrequency[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is TermFrequency =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as TermFrequency).token === "string" &&
        typeof (item as TermFrequency).count === "number",
    );
  } catch {
    return [];
  }
}
