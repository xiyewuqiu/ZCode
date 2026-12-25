import type { Node } from "web-tree-sitter";
import type { ContextEdgeKind, ContextSymbolKind } from "../contract.js";

export interface ExtractedSymbolDraft {
  name: string;
  kind: ContextSymbolKind;
  startLine: number;
  endLine: number;
  docStartLine?: number;
  signature: string;
  exported: boolean;
  containerName?: string;
}

export interface ExtractedReferenceDraft {
  sourceSymbol?: string;
  targetSymbol: string;
  kind: ContextEdgeKind;
  line: number;
}

export interface ExtractResult {
  symbols: ExtractedSymbolDraft[];
  imports: string[];
  references: ExtractedReferenceDraft[];
}

/** 单文件符号/导入上限，防止压缩/生成文件把内存撑爆。 */
const MAX_SYMBOLS_PER_FILE = 400;
export const MAX_IMPORTS_PER_FILE = 1_000;
const MAX_SIGNATURE_LENGTH = 200;
const MAX_SIGNATURE_SOURCE_LENGTH = 400;

export class SymbolCollector {
  readonly symbols: ExtractedSymbolDraft[] = [];
  private readonly seen = new Set<string>();

  add(draft: ExtractedSymbolDraft): void {
    if (this.symbols.length >= MAX_SYMBOLS_PER_FILE) {
      return;
    }
    const key = `${draft.kind}:${draft.name}:${draft.startLine}`;
    if (this.seen.has(key)) {
      return;
    }
    this.seen.add(key);
    this.symbols.push(draft);
  }
}

export function startLineOf(node: Node): number {
  return node.startPosition.row + 1;
}

export function endLineOf(node: Node): number {
  return node.endPosition.row + 1;
}

const COMMENT_NODE_TYPES = new Set([
  "comment",
  "line_comment",
  "block_comment",
  // Dart 用 `documentation_comment`；Kotlin/Swift grammar 用 `multiline_comment`
  // 表示块注释。漏掉它们会让新语言的文档注释无法并入切片与符号起始行。
  "documentation_comment",
  "multiline_comment",
]);

/**
 * 向上查找紧邻声明前方的文档注释首行（1-based）：
 * 只合并垂直间隔不超过 1 行的连续注释，避免把模块顶部版权头吸进最后一个声明。
 */
export function findLeadingDocStartLine(node: Node): number | undefined {
  let cursor: Node = node;
  if (
    cursor.parent &&
    (cursor.parent.type === "export_statement" || cursor.parent.type === "decorated_definition")
  ) {
    cursor = cursor.parent;
  }
  let topRow = cursor.startPosition.row;
  let foundComment = false;
  let sibling = cursor.previousSibling;
  while (sibling) {
    if (!COMMENT_NODE_TYPES.has(sibling.type)) {
      break;
    }
    if (topRow - sibling.endPosition.row > 1) {
      break;
    }
    foundComment = true;
    topRow = sibling.startPosition.row;
    sibling = sibling.previousSibling;
  }
  return foundComment ? topRow + 1 : undefined;
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function cleanSignature(text: string): string {
  let value = collapseWhitespace(text);
  value = value.replace(/[\s{;]+$/u, "").replace(/:$/u, "");
  if (value.length > MAX_SIGNATURE_LENGTH) {
    value = `${value.slice(0, MAX_SIGNATURE_LENGTH - 3)}...`;
  }
  return value;
}

/** 截取 [startIndex, endIndex) 并整理为单行签名；过长源码只取前 400 字符。 */
export function signatureSlice(source: string, startIndex: number, endIndex: number): string {
  const start = Math.max(0, Math.min(startIndex, source.length));
  const boundedEnd = Math.max(start, Math.min(endIndex, source.length));
  const end = Math.min(boundedEnd, start + MAX_SIGNATURE_SOURCE_LENGTH);
  return cleanSignature(source.slice(start, end));
}

/** 声明签名：包含 `export` 包装与修饰符，到 body 起点为止。 */
export function declarationSignature(source: string, node: Node): string {
  const body = node.childForFieldName("body");
  const parent = node.parent;
  const startNode = parent && parent.type === "export_statement" ? parent : node;
  return signatureSlice(source, startNode.startIndex, body ? body.startIndex : node.endIndex);
}

/** 成员签名：从名字开始，跳过 public/static/async 等修饰符。 */
export function memberSignature(source: string, node: Node, nameNode: Node): string {
  const body = node.childForFieldName("body");
  return signatureSlice(source, nameNode.startIndex, body ? body.startIndex : node.endIndex);
}

/**
 * 声明签名：截到首个指定类型的子节点之前。
 *
 * Kotlin/Swift/Dart 等 grammar 的 body 不是字段（或是签名节点的兄弟节点），
 * `declarationSignature` 会退化成把整个函数体当签名；这里按节点类型找边界。
 */
export function signatureBeforeFirst(
  source: string,
  node: Node,
  types: ReadonlySet<string>,
): string {
  let end = node.endIndex;
  for (const child of node.namedChildren) {
    if (child && types.has(child.type)) {
      end = child.startIndex;
      break;
    }
  }
  return signatureSlice(source, node.startIndex, end);
}

export function readName(node: Node): string | null {
  const nameNode = node.childForFieldName("name");
  const raw = nameNode?.text.trim();
  if (!raw) {
    return null;
  }
  return raw.replace(/^["'`]|["'`]$/g, "").replace(/^#/, "");
}

export function findFirstDescendant(
  node: Node,
  types: ReadonlySet<string>,
  maxDepth: number,
): Node | null {
  const visit = (current: Node, depth: number): Node | null => {
    for (const child of current.namedChildren) {
      if (!child) {
        continue;
      }
      if (types.has(child.type)) {
        return child;
      }
      if (depth < maxDepth) {
        const found = visit(child, depth + 1);
        if (found) {
          return found;
        }
      }
    }
    return null;
  };
  return visit(node, 0);
}

export function collectDescendants(
  node: Node,
  types: ReadonlySet<string>,
  maxDepth: number,
): Node[] {
  const found: Node[] = [];
  const visit = (current: Node, depth: number): void => {
    for (const child of current.namedChildren) {
      if (!child) {
        continue;
      }
      if (types.has(child.type)) {
        found.push(child);
        continue;
      }
      if (depth < maxDepth) {
        visit(child, depth + 1);
      }
    }
  };
  visit(node, 0);
  return found;
}

/** 去掉 TS/JS 模块说明符的引号。 */
export function unquoteSpecifier(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
