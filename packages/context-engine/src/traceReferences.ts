import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  ContextTraceCallSite,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
} from "./contract.js";
import { toWorkspaceRelative } from "./paths.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import {
  findChunksForRange,
  loadChunksByIds,
  queryMatchingSymbols,
  queryReferenceEdges,
  queryTrigramChunks,
} from "./sqliteQueries.js";
import { normalizeIdentifier } from "./tokenizer.js";

/**
 * 全工作区引用追溯（V2）：
 * 1. 从 SQLite `symbols` 找出符号定义位置；
 * 2. 直接查 SQLite `edges` 中的 AST call/type_ref/jsx 边（覆盖整个仓库而非只看前 4 个词法文件）；
 * 3. 当符号名较冷僻或存在未建边动态引用时，辅以 `chunks_trigram` 补充召回；
 * 4. 精确提取对应源码行的文本，按 focus/file_path 排序并过滤声明行。
 */

const MAX_LINE_CHARS = 400;
const MAX_TOTAL_SITES = 50;

function symbolLookupBase(raw: string): string {
  const parts = raw.trim().split(/[.:#]+/u).filter(Boolean);
  return parts[parts.length - 1] ?? raw.trim();
}

export async function traceReferencesFromStore(
  store: ContextSqliteStore,
  input: ContextTraceReferencesInput,
): Promise<ContextTraceReferencesResult> {
  const baseName = symbolLookupBase(input.symbol);
  if (!baseName) {
    return {
      symbol: input.symbol,
      definitions: [],
      callSites: [],
      filesScanned: 0,
      truncated: false,
    };
  }

  const limit = Math.max(1, Math.min(MAX_TOTAL_SITES, input.limit ?? 24));
  const focusRel = input.filePath
    ? toWorkspaceRelative(input.workspacePath, input.filePath) ?? undefined
    : undefined;
  const norm = normalizeIdentifier(baseName);

  const symDefs = queryMatchingSymbols(store, norm ? [norm] : [], [baseName.toLowerCase()], 20);
  const definitionKeys = new Set(symDefs.map((s) => `${s.filePath}:${s.startLine}`));
  const definitions = symDefs.slice(0, 8).map((sym) => {
    const chunk = findChunksForRange(store, sym.filePath, sym.startLine, sym.endLine)[0];
    return {
      filePath: sym.filePath,
      symbolName: sym.containerName ? `${sym.containerName}.${sym.name}` : sym.name,
      kind: sym.kind,
      startLine: sym.startLine,
      endLine: sym.endLine,
      signature: sym.signature,
      snippet: chunk?.content.slice(0, 1_200) ?? sym.signature,
      score: focusRel && sym.filePath === focusRel ? 2 : 1,
    };
  });

  // 1. AST 结构化引用边查询（精确覆盖整库）
  const astEdges = queryReferenceEdges(store, baseName, MAX_TOTAL_SITES * 2);
  const siteCandidates = new Map<
    string,
    { filePath: string; line: number; kind: ContextTraceCallSite["kind"]; callerSymbol?: string }
  >();

  for (const edge of astEdges) {
    if (focusRel && edge.targetFile && edge.targetFile !== focusRel) {
      // 指定定义文件时，仍允许未解析到 targetFile 的同名跨包调用候选进入，但优先同 targetFile
    }
    const key = `${edge.sourceFile}:${edge.line}`;
    if (definitionKeys.has(key)) continue;
    siteCandidates.set(key, {
      filePath: edge.sourceFile,
      line: edge.line,
      kind: edge.kind,
      ...(edge.sourceSymbol ? { callerSymbol: edge.sourceSymbol } : {}),
    });
  }

  // 2. FTS5 trigram 补充召回（处理动态调用、字符串绑定或注释/非 AST 语言）
  if (siteCandidates.size < limit && Array.from(baseName).length >= 3) {
    const escaped = baseName.replace(/"/g, "");
    const trigramChunkIds = queryTrigramChunks(store, `"${escaped}"`, 40);
    if (trigramChunkIds.length > 0) {
      const chunks = loadChunksByIds(store, trigramChunkIds);
      const wordPattern = new RegExp(`\\b${escapeRegExp(baseName)}\\b`);
      for (const chunk of chunks.values()) {
        const lines = chunk.content.split(/\r?\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const lineNo = chunk.startLine + i;
          const lineText = lines[i] ?? "";
          if (!wordPattern.test(lineText)) continue;
          const key = `${chunk.filePath}:${lineNo}`;
          if (definitionKeys.has(key) || siteCandidates.has(key)) continue;
          siteCandidates.set(key, {
            filePath: chunk.filePath,
            line: lineNo,
            kind: "lexical",
            ...(chunk.symbolName ? { callerSymbol: chunk.symbolName } : {}),
          });
          if (siteCandidates.size >= limit * 2) break;
        }
        if (siteCandidates.size >= limit * 2) break;
      }
    }
  }

  // 读取源码精确单行文本（先读缓存块复用内存，未命中才按需读盘）
  const orderedCandidates = [...siteCandidates.values()].sort((a, b) => {
    const aAst = a.kind !== "lexical" ? 1 : 0;
    const bAst = b.kind !== "lexical" ? 1 : 0;
    if (bAst !== aAst) return bAst - aAst;
    if (focusRel) {
      const af = a.filePath === focusRel ? 1 : 0;
      const bf = b.filePath === focusRel ? 1 : 0;
      if (bf !== af) return bf - af;
    }
    return a.filePath.localeCompare(b.filePath) || a.line - b.line;
  });

  const targetFiles = new Set(orderedCandidates.slice(0, limit).map((c) => c.filePath));
  const linesByFile = new Map<string, string[]>();
  for (const filePath of targetFiles) {
    try {
      const raw = await readFile(resolve(input.workspacePath, filePath), "utf8");
      linesByFile.set(filePath, raw.split(/\r?\n/u));
    } catch {
      // 文件已删除/不可读时跳过
    }
  }

  const callSites: ContextTraceCallSite[] = [];
  for (const item of orderedCandidates) {
    if (callSites.length >= limit) break;
    const lines = linesByFile.get(item.filePath);
    const rawLine = lines?.[item.line - 1]?.trim();
    if (!rawLine) continue;
    callSites.push({
      filePath: item.filePath,
      line: item.line,
      kind: item.kind,
      ...(item.callerSymbol ? { callerSymbol: item.callerSymbol } : {}),
      text:
        rawLine.length > MAX_LINE_CHARS ? `${rawLine.slice(0, MAX_LINE_CHARS - 3)}...` : rawLine,
    });
  }

  return {
    symbol: input.symbol,
    definitions,
    callSites,
    filesScanned: targetFiles.size,
    truncated: orderedCandidates.length > callSites.length,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
