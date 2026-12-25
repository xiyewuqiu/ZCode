import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

/**
 * Ruby 符号提取。
 *
 * 节点形状（tree-sitter-ruby，实测）：
 * - `class`/`module` 的名是 `name: (constant)`，方法体是 `body: (body_statement)`；
 * - 方法 `method name: (identifier)`，类方法 `singleton_method object: (self) name:`；
 * - `require "json"` 是 `call method: (identifier) arguments: (argument_list (string))`；
 * - 文档注释是 `comment` 节点。
 *
 * Ruby 没有 export 关键字：默认 public，`private` 之后的成员会被误判为导出。
 * 保守起见一律标记 exported=true——宁可多召回边，也不要静默丢符号。
 */

const CONTAINER_TYPE = "body_statement";
const IMPORT_CALLS = new Set(["require", "require_relative", "load"]);

export function extractRuby(root: Node, source: string): ExtractResult {
  const collector = new SymbolCollector();
  const imports: string[] = [];
  const seenImports = new Set<string>();

  const addImport = (value: string): void => {
    const specifier = value.trim();
    if (!specifier || seenImports.has(specifier) || imports.length >= MAX_IMPORTS_PER_FILE) {
      return;
    }
    seenImports.add(specifier);
    imports.push(specifier);
  };

  const readImportCall = (node: Node): void => {
    if (node.type !== "call") return;
    const method = node.childForFieldName("method")?.text.trim();
    if (!method || !IMPORT_CALLS.has(method)) return;
    const args = node.childForFieldName("arguments");
    const first = args?.namedChildren[0];
    if (!first) return;
    if (first.type === "string") {
      addImport(readStringContent(first));
    } else if (first.type === "argument_list") {
      for (const arg of first.namedChildren) {
        if (arg?.type === "string") addImport(readStringContent(arg));
      }
    }
  };

  const visit = (node: Node, container: string | null): void => {
    readImportCall(node);
    switch (node.type) {
      case "class":
      case "module": {
        const name = node.childForFieldName("name")?.text.trim();
        if (!name) return;
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "class",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: declarationSignature(source, node),
          exported: true,
        });
        const body = node.childForFieldName("body");
        if (body) {
          for (const child of body.namedChildren) {
            if (child) visit(child, name);
          }
        }
        return;
      }
      case "method":
      case "singleton_method": {
        const name = node.childForFieldName("name")?.text.trim();
        if (!name) return;
        const docStartLine = findLeadingDocStartLine(node);
        const effectiveContainer =
          node.type === "singleton_method" ? (container ?? "self") : container;
        collector.add({
          name,
          kind: container || node.type === "singleton_method" ? "method" : "function",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: declarationSignature(source, node),
          exported: true,
          ...(effectiveContainer ? { containerName: effectiveContainer } : {}),
        });
        return;
      }
      case CONTAINER_TYPE: {
        for (const child of node.namedChildren) {
          if (child) visit(child, container);
        }
        return;
      }
      default:
        return;
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child, null);
  }

  return { symbols: collector.symbols, imports, references: [] };
}

function readStringContent(node: Node): string {
  const content = node.namedChildren.find((child): child is Node =>
    Boolean(child && child.type === "string_content"),
  );
  return (content?.text ?? node.text).trim().replace(/^["']|["']$/g, "");
}
