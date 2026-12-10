import type { ContextSqliteStore } from "../sqliteStore.js";
import type { TermFrequency } from "../tokenizer.js";
import { buildCochangeEdges } from "./cochange.js";
import type { StoredLineageCommit } from "./types.js";

/**
 * Git Lineage SQLite 持久化层（与代码索引共享 context-v2.sqlite，原子写入且无 8MB JSON 限制）。
 */

export interface LineageSnapshotFromStore {
  commits: StoredLineageCommit[];
  skipped: string[];
  generatedAt: number;
}

export function readLineageFromStore(store: ContextSqliteStore): LineageSnapshotFromStore {
  const rows = store.db
    .prepare(
      `SELECT sha, short_sha, author, authored_at, subject, body, intent, summary,
              modules_json, files_json, symbols_json, edge_cases_json, excerpt, terms_json, length, enriched
       FROM lineage_commits
       ORDER BY authored_at DESC`,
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

  const skippedRows = store.db.prepare("SELECT sha FROM lineage_skipped").all() as Array<{
    sha: string;
  }>;

  const generatedAtStr = store.getMeta("lineage_generated_at");
  const generatedAt = generatedAtStr ? Number(generatedAtStr) : 0;

  return {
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
): void {
  const now = Date.now();
  store.runTransaction(() => {
    store.db.exec("DELETE FROM lineage_commits;");
    store.db.exec("DELETE FROM lineage_skipped;");

    const insertCommit = store.db.prepare(
      `INSERT INTO lineage_commits(
         sha, short_sha, author, authored_at, subject, body, intent, summary,
         modules_json, files_json, symbols_json, edge_cases_json, excerpt, terms_json, length, enriched
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of commits.slice(0, 200)) {
      insertCommit.run(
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
      );
    }

    const insertSkipped = store.db.prepare(`INSERT OR IGNORE INTO lineage_skipped(sha) VALUES(?)`);
    for (const sha of skipped.slice(0, 400)) {
      insertSkipped.run(sha);
    }

    store.db.exec("DELETE FROM cochange_edges;");
    const insertCochange = store.db.prepare(
      `INSERT INTO cochange_edges(file_a, file_b, weight, commit_count, last_authored_at)
       VALUES(?, ?, ?, ?, ?)`,
    );
    for (const edge of buildCochangeEdges(commits, now)) {
      insertCochange.run(
        edge.fileA,
        edge.fileB,
        edge.weight,
        edge.commitCount,
        edge.lastAuthoredAt,
      );
    }

    store.setMeta("lineage_generated_at", String(now));
  });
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
