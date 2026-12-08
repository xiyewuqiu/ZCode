import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ContextEngineLogger, ContextLanguage, ContextSymbol, ContextSymbolKind } from "./contract.js";
import { CONTEXT_LANGUAGES } from "./languages.js";
import { MAX_TERMS_PER_FILE, type TermFrequency } from "./tokenizer.js";
import type { IndexData, IndexedFile } from "./indexData.js";

/** 缓存格式版本：不做旧版本迁移，版本不符直接丢弃重建。 */
export const CONTEXT_INDEX_CACHE_VERSION = 1;
export const CONTEXT_INDEX_CACHE_FILE = "context-index.json";

const MAX_CACHE_FILES = 50_000;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_IMPORTS_PER_FILE = 2_000;
const SYMBOL_KINDS = new Set<ContextSymbolKind>([
  "class",
  "function",
  "method",
  "interface",
  "type",
  "enum",
  "variable",
  "import",
  "export",
]);
const LANGUAGES = new Set<string>(CONTEXT_LANGUAGES);

export interface CachedSymbol {
  id: string;
  name: string;
  kind: ContextSymbolKind;
  startLine: number;
  endLine: number;
  signature: string;
  exported: boolean;
  containerName?: string;
}

export interface CachedFile {
  path: string;
  hash: string;
  language: ContextLanguage | null;
  textOnly: boolean;
  symbols: CachedSymbol[];
  imports: string[];
  terms: TermFrequency[];
  length: number;
}

export interface CachedIndex {
  generatedAt: number;
  goModulePath: string | null;
  files: CachedFile[];
}

export async function readIndexCache(
  cacheDir: string,
  workspacePath: string,
  logger: ContextEngineLogger,
): Promise<CachedIndex | null> {
  const cachePath = join(cacheDir, CONTEXT_INDEX_CACHE_FILE);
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
    logger.warn("context-engine: ignoring unreadable index cache", error);
    return null;
  }

  const cache = parseCache(parsed, workspacePath);
  if (!cache) {
    logger.warn("context-engine: ignoring index cache with mismatched version or shape");
    return null;
  }
  return cache;
}

export async function writeIndexCache(
  cacheDir: string,
  workspacePath: string,
  data: IndexData,
  logger: ContextEngineLogger,
): Promise<void> {
  const payload = JSON.stringify({
    v: CONTEXT_INDEX_CACHE_VERSION,
    ws: workspacePath,
    at: data.generatedAt,
    go: data.goModulePath,
    files: data.fileList.map((file) => ({
      p: file.path,
      h: file.hash,
      l: file.language,
      t: file.textOnly,
      s: file.symbols.map((symbol) => ({
        i: symbol.id,
        n: symbol.name,
        k: symbol.kind,
        b: symbol.startLine,
        e: symbol.endLine,
        g: symbol.signature,
        x: symbol.exported,
        ...(symbol.containerName ? { c: symbol.containerName } : {}),
      })),
      im: file.imports,
      w: file.terms.map((term) => [term.token, term.count]),
      d: file.length,
    })),
  });

  if (payload.length > MAX_CACHE_BYTES) {
    logger.warn(
      `context-engine: index cache exceeds ${MAX_CACHE_BYTES} bytes; skipping persist (files=${data.fileList.length})`,
    );
    return;
  }

  const cachePath = join(cacheDir, CONTEXT_INDEX_CACHE_FILE);
  const tempPath = `${cachePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(tempPath, payload, "utf8");
    // 临时文件 + rename，避免进程中断留下半截 JSON。
    await rename(tempPath, cachePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    logger.warn("context-engine: failed to persist index cache", error);
  }
}

export function cachedFileToIndexedFile(cached: CachedFile): IndexedFile {
  const symbols: ContextSymbol[] = cached.symbols.map((symbol) => ({
    id: symbol.id,
    name: symbol.name,
    kind: symbol.kind,
    filePath: cached.path,
    startLine: symbol.startLine,
    endLine: symbol.endLine,
    signature: symbol.signature,
    exported: symbol.exported,
    ...(symbol.containerName ? { containerName: symbol.containerName } : {}),
  }));
  return {
    path: cached.path,
    language: cached.language,
    hash: cached.hash,
    textOnly: cached.textOnly,
    symbols,
    imports: cached.imports,
    terms: cached.terms,
    length: cached.length,
  };
}

function parseCache(value: unknown, workspacePath: string): CachedIndex | null {
  if (!isRecord(value) || value.v !== CONTEXT_INDEX_CACHE_VERSION) {
    return null;
  }
  if (typeof value.ws !== "string" || resolve(value.ws) !== resolve(workspacePath)) {
    return null;
  }
  const generatedAt = asFiniteNumber(value.at);
  if (generatedAt === null || generatedAt <= 0) {
    return null;
  }
  const goModulePath = value.go === null ? null : typeof value.go === "string" ? value.go : undefined;
  if (goModulePath === undefined) {
    return null;
  }
  if (!Array.isArray(value.files) || value.files.length > MAX_CACHE_FILES) {
    return null;
  }

  const files: CachedFile[] = [];
  for (const entry of value.files) {
    const file = parseFile(entry);
    if (!file) {
      return null;
    }
    files.push(file);
  }
  return { generatedAt, goModulePath, files };
}

function parseFile(value: unknown): CachedFile | null {
  if (!isRecord(value)) {
    return null;
  }
  if (
    typeof value.p !== "string" ||
    !value.p ||
    value.p.startsWith("/") ||
    value.p.includes("\\") ||
    value.p.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return null;
  }
  if (typeof value.h !== "string" || !/^[a-f0-9]{64}$/u.test(value.h)) {
    return null;
  }
  const language =
    value.l === null ? null : typeof value.l === "string" && LANGUAGES.has(value.l) ? (value.l as ContextLanguage) : undefined;
  if (language === undefined) {
    return null;
  }
  if (typeof value.t !== "boolean") {
    return null;
  }
  const length = asFiniteNumber(value.d);
  if (length === null || length < 0) {
    return null;
  }
  if (!Array.isArray(value.im) || value.im.length > MAX_IMPORTS_PER_FILE) {
    return null;
  }
  const imports: string[] = [];
  for (const entry of value.im) {
    if (typeof entry !== "string") {
      return null;
    }
    imports.push(entry);
  }
  if (!Array.isArray(value.s)) {
    return null;
  }
  const symbols: CachedSymbol[] = [];
  for (const entry of value.s) {
    const symbol = parseSymbol(entry);
    if (!symbol) {
      return null;
    }
    symbols.push(symbol);
  }
  const terms = parseTerms(value.w);
  if (!terms) {
    return null;
  }
  return { path: value.p, hash: value.h, language, textOnly: value.t, symbols, imports, terms, length };
}

function parseSymbol(value: unknown): CachedSymbol | null {
  if (!isRecord(value)) {
    return null;
  }
  if (
    typeof value.i !== "string" ||
    typeof value.n !== "string" ||
    !value.n ||
    typeof value.k !== "string" ||
    !SYMBOL_KINDS.has(value.k as ContextSymbolKind) ||
    typeof value.g !== "string" ||
    typeof value.x !== "boolean"
  ) {
    return null;
  }
  const startLine = asFiniteNumber(value.b);
  const endLine = asFiniteNumber(value.e);
  if (startLine === null || endLine === null || startLine < 1 || endLine < startLine) {
    return null;
  }
  if (value.c !== undefined && typeof value.c !== "string") {
    return null;
  }
  return {
    id: value.i,
    name: value.n,
    kind: value.k as ContextSymbolKind,
    startLine,
    endLine,
    signature: value.g,
    exported: value.x,
    ...(typeof value.c === "string" ? { containerName: value.c } : {}),
  };
}

function parseTerms(value: unknown): TermFrequency[] | null {
  if (!Array.isArray(value) || value.length > MAX_TERMS_PER_FILE) {
    return null;
  }
  const terms: TermFrequency[] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      return null;
    }
    const token = entry[0];
    const count = entry[1];
    if (typeof token !== "string" || !token || typeof count !== "number" || !Number.isFinite(count) || count <= 0) {
      return null;
    }
    terms.push({ token, count });
  }
  return terms;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
