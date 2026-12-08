import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ContextEngineLogger } from "../contract.js";
import type { TermFrequency } from "../tokenizer.js";
import { MAX_LINEAGE_TERMS } from "./terms.js";
import type { StoredLineageCommit } from "./types.js";

/** 缓存格式版本：不做旧版本迁移，版本/形状不符直接整份重建。 */
export const LINEAGE_CACHE_VERSION = 1;
export const LINEAGE_CACHE_FILE = "lineage.json";

const MAX_CACHED_COMMITS = 200;
const MAX_SKIPPED_SHAS = 400;
const MAX_TERMS_PER_COMMIT = MAX_LINEAGE_TERMS;
const MAX_BODY_CHARS = 4_000;
const MAX_EXCERPT_CHARS = 4_000;
const MAX_TEXT_CHARS = 2_000;
const MAX_LIST_ITEMS = 32;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;

export interface CachedLineage {
  generatedAt: number;
  skipped: string[];
  commits: StoredLineageCommit[];
}

/**
 * 读取 workspace 级 lineage 缓存。
 * 缺失、损坏或版本不符都返回 null；调用方按空缓存重建，不做迁移。
 */
export async function readLineageCache(
  cacheDir: string,
  workspacePath: string,
  logger: ContextEngineLogger,
): Promise<CachedLineage | null> {
  const cachePath = join(cacheDir, LINEAGE_CACHE_FILE);
  let raw: string;
  try {
    raw = await readFile(cachePath, "utf8");
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    logger.warn("context-engine: ignoring unreadable lineage cache", error);
    return null;
  }

  const cache = parseLineageCache(parsed, workspacePath);
  if (!cache) {
    logger.warn("context-engine: ignoring lineage cache with mismatched version or shape");
    return null;
  }
  return cache;
}

/** 临时文件 + rename；进程中断不会留下半截 JSON。 */
export async function writeLineageCache(
  cacheDir: string,
  workspacePath: string,
  cache: CachedLineage,
  logger: ContextEngineLogger,
): Promise<void> {
  const payload = JSON.stringify({
    v: LINEAGE_CACHE_VERSION,
    ws: resolve(workspacePath),
    at: cache.generatedAt,
    skipped: cache.skipped.slice(0, MAX_SKIPPED_SHAS),
    commits: cache.commits.slice(0, MAX_CACHED_COMMITS).map(serializeCommit),
  });
  if (payload.length > MAX_CACHE_BYTES) {
    logger.warn(
      `context-engine: lineage cache exceeds ${MAX_CACHE_BYTES} bytes; skipping persist (commits=${cache.commits.length})`,
    );
    return;
  }

  const cachePath = join(cacheDir, LINEAGE_CACHE_FILE);
  const tempPath = `${cachePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(tempPath, payload, "utf8");
    await rename(tempPath, cachePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    logger.warn("context-engine: failed to persist lineage cache", error);
  }
}

function serializeCommit(commit: StoredLineageCommit): Record<string, unknown> {
  return {
    sha: commit.sha,
    short: commit.shortSha,
    author: commit.author,
    at: commit.authoredAt,
    subject: commit.subject,
    body: commit.body,
    intent: commit.intent,
    summary: commit.summary,
    modules: commit.modules,
    files: commit.files,
    symbols: commit.symbols,
    edge: commit.edgeCases,
    excerpt: commit.excerpt,
    terms: commit.terms.map((term) => [term.token, term.count]),
    len: commit.length,
    enriched: commit.enriched,
  };
}

function parseLineageCache(value: unknown, workspacePath: string): CachedLineage | null {
  if (!isRecord(value) || value.v !== LINEAGE_CACHE_VERSION) {
    return null;
  }
  if (typeof value.ws !== "string" || resolve(value.ws) !== resolve(workspacePath)) {
    return null;
  }
  const generatedAt = asFiniteNumber(value.at);
  if (generatedAt === null || generatedAt <= 0) {
    return null;
  }
  if (!Array.isArray(value.commits) || value.commits.length > MAX_CACHED_COMMITS) {
    return null;
  }
  if (!Array.isArray(value.skipped) || value.skipped.length > MAX_SKIPPED_SHAS) {
    return null;
  }

  const skipped: string[] = [];
  for (const entry of value.skipped) {
    if (typeof entry !== "string" || !isSha(entry)) {
      return null;
    }
    skipped.push(entry);
  }

  const commits: StoredLineageCommit[] = [];
  const seen = new Set<string>();
  for (const entry of value.commits) {
    const commit = parseCommit(entry);
    if (!commit || seen.has(commit.sha)) {
      return null;
    }
    seen.add(commit.sha);
    commits.push(commit);
  }
  return { generatedAt, skipped, commits };
}

function parseCommit(value: unknown): StoredLineageCommit | null {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value.sha !== "string" || !isSha(value.sha)) {
    return null;
  }
  if (
    typeof value.short !== "string" ||
    !value.short ||
    typeof value.author !== "string" ||
    typeof value.subject !== "string" ||
    typeof value.body !== "string" ||
    value.body.length > MAX_BODY_CHARS ||
    typeof value.intent !== "string" ||
    typeof value.summary !== "string" ||
    typeof value.excerpt !== "string" ||
    value.excerpt.length > MAX_EXCERPT_CHARS ||
    typeof value.enriched !== "boolean"
  ) {
    return null;
  }
  const authoredAt = asFiniteNumber(value.at);
  const length = asFiniteNumber(value.len);
  if (authoredAt === null || authoredAt <= 0 || length === null || length < 0) {
    return null;
  }
  const modules = parseStringList(value.modules);
  const files = parseStringList(value.files);
  const symbols = parseStringList(value.symbols);
  const edgeCases = parseStringList(value.edge);
  if (!modules || !files || !symbols || !edgeCases) {
    return null;
  }
  const terms = parseTerms(value.terms);
  if (!terms) {
    return null;
  }

  return {
    sha: value.sha,
    shortSha: value.short,
    author: value.author.slice(0, MAX_TEXT_CHARS),
    authoredAt,
    subject: value.subject.slice(0, 500),
    body: value.body,
    intent: value.intent.slice(0, 200),
    summary: value.summary.slice(0, MAX_TEXT_CHARS),
    modules,
    files,
    symbols,
    edgeCases,
    excerpt: value.excerpt,
    terms,
    length,
    enriched: value.enriched,
  };
}

function parseStringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) {
    return null;
  }
  const list: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length > MAX_TEXT_CHARS) {
      return null;
    }
    list.push(entry);
  }
  return list;
}

function parseTerms(value: unknown): TermFrequency[] | null {
  if (!Array.isArray(value) || value.length > MAX_TERMS_PER_COMMIT) {
    return null;
  }
  const terms: TermFrequency[] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      return null;
    }
    const token = entry[0];
    const count = entry[1];
    if (
      typeof token !== "string" ||
      !token ||
      typeof count !== "number" ||
      !Number.isFinite(count) ||
      count <= 0
    ) {
      return null;
    }
    terms.push({ token, count });
  }
  return terms;
}

function isSha(value: string): boolean {
  return /^[0-9a-f]{40,64}$/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
