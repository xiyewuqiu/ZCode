import { createHash } from "node:crypto";
import type { Node } from "web-tree-sitter";
import type { ContextChunk, ContextLanguage, ContextSymbol } from "./contract.js";
import { findLeadingDocStartLine } from "./extract/shared.js";

/**
 * cAST（AST 结构感知递归切片）：
 * - 基于 Tree-sitter CST 边界递归分割大函数/大类、合并短相邻声明；
 * - 强制把紧邻声明上方的文档注释（JSDoc / docstrings / `///`）并入切片范围；
 * - 文本与 Markdown/JSON/YAML 等按结构标题/空行段落分块并附带微量重叠。
 */

const TARGET_CHUNK_CHARS = 1_500;
const MAX_CHUNK_CHARS = 2_800;
const TARGET_CHUNK_LINES = 52;
const MAX_CHUNK_LINES = 88;
const TEXT_OVERLAP_LINES = 4;
const MAX_CHUNKS_PER_FILE = 320;

const COMMENT_TYPES = new Set(["comment", "line_comment", "block_comment"]);
const CONTAINER_NODE_TYPES = new Set([
  "export_statement",
  "decorated_definition",
  "class_declaration",
  "abstract_class_declaration",
  "class_definition",
  "internal_module",
  "module",
  "impl_item",
  "trait_item",
  "mod_item",
  "function_declaration",
  "function_definition",
  "function_item",
  "method_definition",
  "method_declaration",
]);

interface Span {
  startLine: number;
  endLine: number;
}

function hashChunkContent(filePath: string, content: string): string {
  return createHash("sha256").update(`${filePath}\n${content}`).digest("hex").slice(0, 16);
}

function sliceLinesText(lines: readonly string[], startLine: number, endLine: number): string {
  const s = Math.max(1, startLine) - 1;
  const e = Math.min(lines.length, endLine);
  return lines.slice(s, e).join("\n");
}

function spanFits(lines: readonly string[], span: Span): boolean {
  const lineCount = span.endLine - span.startLine + 1;
  if (lineCount > MAX_CHUNK_LINES) return false;
  let chars = 0;
  for (let i = span.startLine - 1; i < span.endLine && i < lines.length; i += 1) {
    chars += (lines[i]?.length ?? 0) + 1;
    if (chars > MAX_CHUNK_CHARS) return false;
  }
  return true;
}

function splitLargeSpanByLines(span: Span, lines: readonly string[]): Span[] {
  const out: Span[] = [];
  let cursor = span.startLine;
  while (cursor <= span.endLine && out.length < MAX_CHUNKS_PER_FILE) {
    let end = cursor;
    let chars = 0;
    while (end <= span.endLine) {
      const nextLen = (lines[end - 1]?.length ?? 0) + 1;
      if (end > cursor && (end - cursor + 1 > TARGET_CHUNK_LINES || chars + nextLen > TARGET_CHUNK_CHARS)) {
        break;
      }
      chars += nextLen;
      end += 1;
    }
    const clampedEnd = Math.min(span.endLine, Math.max(cursor, end - 1));
    out.push({ startLine: cursor, endLine: clampedEnd });
    if (clampedEnd >= span.endLine) break;
    cursor = Math.max(cursor + 1, clampedEnd - TEXT_OVERLAP_LINES + 1);
  }
  return out;
}

function resolveAstSpanList(root: Node, lines: readonly string[]): Span[] {
  const leafSpans: Span[] = [];

  const collectRecursive = (container: Node, minStartLine: number): void => {
    const children = container.namedChildren;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!child || COMMENT_TYPES.has(child.type)) continue;

      const docLine = findLeadingDocStartLine(child);
      const startLine = Math.max(minStartLine, docLine ?? child.startPosition.row + 1);
      const endLine = Math.min(lines.length, child.endPosition.row + 1);
      if (endLine < startLine) continue;

      const fullSpan: Span = { startLine, endLine };
      if (spanFits(lines, fullSpan)) {
        leafSpans.push(fullSpan);
        continue;
      }

      if (CONTAINER_NODE_TYPES.has(child.type)) {
        const innerTarget =
          child.childForFieldName("body") ??
          child.childForFieldName("declaration") ??
          child;
        const innerHasChildren = innerTarget.namedChildren.some(
          (grand) => grand && !COMMENT_TYPES.has(grand.type),
        );
        if (innerHasChildren && innerTarget !== container) {
          // 保留声明头（例如 class Foo {）单独进一个小跨度，随后递归内部方法/语句。
          const headerEnd = Math.min(endLine, innerTarget.startPosition.row + 1);
          if (headerEnd >= startLine && headerEnd < endLine) {
            leafSpans.push({ startLine, endLine: headerEnd });
            collectRecursive(innerTarget, headerEnd + 1);
            continue;
          }
          collectRecursive(innerTarget, startLine);
          continue;
        }
      }

      // 若是超大 statement_block / 顶层语句列表但还能往下拆，尝试拆子块，否则按行切。
      if (child.namedChildCount > 1 && child.type !== "string" && child.type !== "template_string") {
        const prevLen = leafSpans.length;
        collectRecursive(child, startLine);
        if (leafSpans.length > prevLen) continue;
      }

      for (const piece of splitLargeSpanByLines(fullSpan, lines)) {
        leafSpans.push(piece);
      }
    }
  };

  collectRecursive(root, 1);

  if (leafSpans.length === 0) {
    return splitLargeSpanByLines({ startLine: 1, endLine: lines.length }, lines);
  }

  // 把顶部未被覆盖的 import / file-header 行放进首个切片或独立前导块，保证全文不遗漏。
  const firstSpan = leafSpans[0]!;
  if (firstSpan.startLine > 1) {
    const headerEnd = firstSpan.startLine - 1;
    leafSpans.unshift(...splitLargeSpanByLines({ startLine: 1, endLine: headerEnd }, lines));
  }

  // 合并相邻小的 sibling 切片（不跨越超大上限），降低碎片率同时保持语义凝聚。
  const merged: Span[] = [];
  for (const span of leafSpans) {
    if (merged.length === 0) {
      merged.push({ ...span });
      continue;
    }
    const last = merged[merged.length - 1]!;
    const candidate: Span = {
      startLine: last.startLine,
      endLine: Math.max(last.endLine, span.endLine),
    };
    const gap = span.startLine - last.endLine;
    if (gap <= 4 && spanFits(lines, candidate) && candidate.endLine - candidate.startLine + 1 <= TARGET_CHUNK_LINES) {
      last.endLine = candidate.endLine;
    } else {
      merged.push({ ...span });
    }
  }
  return merged.slice(0, MAX_CHUNKS_PER_FILE);
}

function buildTextSpans(filePath: string, lines: readonly string[]): Span[] {
  if (lines.length === 0) return [];
  const isMarkdown = /\.(?:md|mdx)$/iu.test(filePath);
  const boundaries: number[] = [1];

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const prev = lines[i - 1] ?? "";
    if (isMarkdown && /^#{1,4}\s+/u.test(line)) {
      boundaries.push(i + 1);
    } else if (!isMarkdown && line.trim() === "" && prev.trim() !== "") {
      boundaries.push(i + 1);
    }
  }
  boundaries.push(lines.length + 1);

  const rawBlocks: Span[] = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const s = boundaries[i]!;
    const e = boundaries[i + 1]! - 1;
    if (e >= s) rawBlocks.push({ startLine: s, endLine: e });
  }

  const merged: Span[] = [];
  for (const block of rawBlocks) {
    if (!spanFits(lines, block)) {
      merged.push(...splitLargeSpanByLines(block, lines));
      continue;
    }
    const last = merged[merged.length - 1];
    if (last) {
      const combined: Span = { startLine: last.startLine, endLine: block.endLine };
      if (spanFits(lines, combined) && combined.endLine - combined.startLine + 1 <= TARGET_CHUNK_LINES) {
        last.endLine = block.endLine;
        continue;
      }
    }
    merged.push({ ...block });
  }

  return merged.length > 0
    ? merged.slice(0, MAX_CHUNKS_PER_FILE)
    : splitLargeSpanByLines({ startLine: 1, endLine: lines.length }, lines);
}

function findBestSymbolForSpan(
  span: Span,
  symbols: readonly ContextSymbol[],
): ContextSymbol | undefined {
  let exactOrContained: ContextSymbol | undefined;
  let bestScore = -1;
  for (const sym of symbols) {
    if (sym.kind === "import" || sym.kind === "export") continue;
    const symStart = sym.docStartLine ?? sym.startLine;
    const overlapStart = Math.max(span.startLine, symStart);
    const overlapEnd = Math.min(span.endLine, sym.endLine);
    if (overlapEnd < overlapStart) continue;
    const overlapLines = overlapEnd - overlapStart + 1;
    const score =
      overlapLines * 10 +
      (sym.kind === "function" || sym.kind === "method" || sym.kind === "class" ? 5 : 0) +
      (sym.exported ? 2 : 0);
    if (score > bestScore) {
      bestScore = score;
      exactOrContained = sym;
    }
  }
  return exactOrContained;
}

export function buildFileChunks(input: {
  filePath: string;
  language: ContextLanguage | null;
  root: Node | null;
  source: string;
  symbols: readonly ContextSymbol[];
}): ContextChunk[] {
  const { filePath, root, source, symbols } = input;
  const normalizedSource = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const lines = normalizedSource.split(/\r?\n/u);
  if (lines.length === 0 || (lines.length === 1 && lines[0] === "")) {
    return [];
  }

  const spans = root ? resolveAstSpanList(root, lines) : buildTextSpans(filePath, lines);
  const chunks: ContextChunk[] = [];
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    const content = sliceLinesText(lines, span.startLine, span.endLine);
    if (!content.trim()) continue;
    const matchedSymbol = findBestSymbolForSpan(span, symbols);
    const chunkIndex = chunks.length;
    chunks.push({
      id: `${filePath}#c${chunkIndex}:${span.startLine}-${span.endLine}`,
      filePath,
      chunkIndex,
      ...(matchedSymbol
        ? {
            symbolName: matchedSymbol.containerName
              ? `${matchedSymbol.containerName}.${matchedSymbol.name}`
              : matchedSymbol.name,
            kind: matchedSymbol.kind,
            signature: matchedSymbol.signature,
          }
        : {
            kind: root ? "block" : "section",
          }),
      startLine: span.startLine,
      endLine: span.endLine,
      contentHash: hashChunkContent(filePath, content),
      content,
      tokensApprox: Math.max(1, Math.ceil(content.length / 4)),
    });
  }
  return chunks;
}
