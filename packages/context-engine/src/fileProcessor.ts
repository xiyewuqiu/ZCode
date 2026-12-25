import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  ContextChunk,
  ContextEngineLogger,
  ContextSymbol,
} from "./contract.js";
import type { ContextLanguage } from "./languages.js";
import { buildFileChunks } from "./chunker.js";
import {
  extractSymbols,
  type ExtractedReferenceDraft,
  type ExtractedSymbolDraft,
} from "./extract/index.js";
import type { ScannedFile } from "./scanner.js";
import type { UpsertFilePayload } from "./sqliteStore.js";
import { countSourceTokens } from "./tokenizer.js";
import { withSyntaxTree } from "./treeSitter.js";

export interface FileProcessOutcome {
  status: "updated" | "unchanged" | "hash_matched_mtime" | "deleted";
  filePath: string;
  references: ExtractedReferenceDraft[];
  mtimeMs?: number;
  payload?: UpsertFilePayload;
}

/**
 * 单文件增量解析单元：执行 mtime/size → sha256 三级快筛与 Tree-sitter cAST 切片，
 * 从主索引协调器拆出以保持职责清晰与单文件体积受控。
 */
export async function processWorkspaceFile(input: {
  workspacePath: string;
  entry: ScannedFile;
  prev:
    | {
        mtimeMs: number;
        size: number;
        sha256: string;
        language?: ContextLanguage | null;
        textOnly?: boolean;
      }
    | undefined;
  maxFileBytes: number;
  logger: ContextEngineLogger;
}): Promise<FileProcessOutcome> {
  const { workspacePath, entry, prev, maxFileBytes, logger } = input;
  const absolutePath = join(workspacePath, entry.path);
  let mtimeMs = 0;
  let size = 0;
  // 降级文件（有 grammar 但上次 AST 解析失败）必须重新尝试：
  // 首次解析失败会记 text_only=1，若此后一直按 mtime/hash 跳过，
  // 这份文件就永远没有符号（历史库里实测有 146 个 TS 文件被这样“焊死”）。
  const degraded = Boolean(prev && prev.textOnly === true && prev.language);
  try {
    const info = await stat(absolutePath);
    if (!info.isFile() || info.size === 0 || info.size > maxFileBytes) {
      return { status: "deleted", filePath: entry.path, references: [] };
    }
    mtimeMs = info.mtimeMs;
    size = info.size;
    // 一级快筛：mtimeMs 与 size 均未变且已在库中有完整记录时，直接零读盘跳过。
    if (!degraded && prev && prev.size === size && Math.abs(prev.mtimeMs - mtimeMs) < 1) {
      return { status: "unchanged", filePath: entry.path, references: [] };
    }
  } catch {
    return { status: "deleted", filePath: entry.path, references: [] };
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(absolutePath);
  } catch {
    return { status: "deleted", filePath: entry.path, references: [] };
  }
  if (buffer.byteLength === 0 || buffer.byteLength > maxFileBytes || looksBinary(buffer)) {
    return { status: "deleted", filePath: entry.path, references: [] };
  }

  const sha256 = createHash("sha256").update(buffer).digest("hex");
  if (!degraded && prev && prev.sha256 === sha256) {
    return { status: "hash_matched_mtime", filePath: entry.path, references: [], mtimeMs };
  }

  let source = buffer.toString("utf8");
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const tokenStats = countSourceTokens(source);
  const language = entry.language;

  let symbols: ContextSymbol[] = [];
  let imports: string[] = [];
  let references: ExtractedReferenceDraft[] = [];
  let chunks: ContextChunk[] = [];
  let astFailed = false;

  if (language) {
    const parsed = await parseAstAndChunks(entry.path, language, source, logger);
    if (parsed) {
      symbols = parsed.symbols;
      imports = parsed.imports;
      references = parsed.references;
      chunks = parsed.chunks;
    } else {
      astFailed = true;
    }
  }

  if (chunks.length === 0) {
    chunks = buildFileChunks({
      filePath: entry.path,
      language: null,
      root: null,
      source,
      symbols,
    });
  }

  return {
    status: "updated",
    filePath: entry.path,
    references,
    payload: {
      meta: {
        filePath: entry.path,
        language,
        textOnly: entry.textOnly || astFailed,
        mtimeMs,
        size,
        sha256,
        totalTokens: tokenStats.total,
        imports,
        updatedAt: Date.now(),
      },
      symbols,
      chunks,
    },
  };
}

export async function readGoModulePath(workspacePath: string): Promise<string | null> {
  try {
    const content = await readFile(join(workspacePath, "go.mod"), "utf8");
    const match = /^\s*module\s+(\S+)/mu.exec(content);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

async function parseAstAndChunks(
  filePath: string,
  language: ContextLanguage,
  source: string,
  logger: ContextEngineLogger,
): Promise<{
  symbols: ContextSymbol[];
  imports: string[];
  references: ExtractedReferenceDraft[];
  chunks: ContextChunk[];
} | null> {
  try {
    return await withSyntaxTree(
      language,
      source,
      (root) => {
        const ext = extractSymbols(language, root, source);
        const symbols = toContextSymbols(filePath, ext.symbols);
        const chunks = buildFileChunks({ filePath, language, root, source, symbols });
        return {
          symbols,
          imports: ext.imports,
          references: ext.references,
          chunks,
        };
      },
      logger,
    );
  } catch (error) {
    logger.debug(`context-engine: AST parse failed for ${filePath}`, error);
    return null;
  }
}

function toContextSymbols(
  filePath: string,
  drafts: readonly ExtractedSymbolDraft[],
): ContextSymbol[] {
  const symbols: ContextSymbol[] = [];
  const seen = new Set<string>();
  for (const draft of drafts) {
    const id = `${filePath}#${draft.kind}:${draft.name}:${draft.startLine}`;
    if (seen.has(id)) continue;
    seen.add(id);
    symbols.push({
      id,
      name: draft.name,
      kind: draft.kind,
      filePath,
      startLine: draft.startLine,
      endLine: draft.endLine,
      ...(draft.docStartLine !== undefined ? { docStartLine: draft.docStartLine } : {}),
      signature: draft.signature,
      exported: draft.exported,
      ...(draft.containerName ? { containerName: draft.containerName } : {}),
    });
  }
  return symbols;
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}
