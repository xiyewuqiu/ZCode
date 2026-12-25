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
 * Lua 符号提取。
 *
 * 节点形状（tree-sitter-lua 0.1.13，实测）：
 * - `function_definition_statement name:`，名字可能是
 *   `(variable table: identifier field|method: identifier)`（`function a.b()` / `function a:b()`）；
 * - `local_function_definition_statement name:` 是模块私有函数；
 * - `local_variable_declaration variable_list > variable name:`；
 * - 该版本 grammar 对 `require("x")` 会产出 ERROR 节点，因此 import 走源码正则兜底
 *   （只匹配 `require`/`require_relative` 字面量，不解析任意表达式）。
 */

const LOCAL_VARIABLE_TYPES = new Set(["local_variable_declaration", "variable_assignment"]);
const REQUIRE_PATTERN = /require(?:_relative)?\s*\(?\s*["']([^"'\r\n]+)["']/gu;

export function extractLua(root: Node, source: string): ExtractResult {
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

  for (const match of source.matchAll(REQUIRE_PATTERN)) {
    if (match[1]) addImport(match[1]);
    if (imports.length >= MAX_IMPORTS_PER_FILE) break;
  }

  const readFunctionName = (
    node: Node,
  ): { name: string; container?: string } | null => {
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return null;
    if (nameNode.type === "variable") {
      const table = nameNode.childForFieldName("table")?.text.trim();
      const field =
        nameNode.childForFieldName("method")?.text.trim() ??
        nameNode.childForFieldName("field")?.text.trim();
      if (field) {
        return table ? { name: field, container: table } : { name: field };
      }
      return null;
    }
    const name = nameNode.text.trim();
    return name ? { name } : null;
  };

  const handleFunction = (node: Node, local: boolean): void => {
    const info = readFunctionName(node);
    if (!info) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name: info.name,
      kind: info.container ? "method" : "function",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: declarationSignature(source, node),
      // local 函数不跨模块可见；全局函数视为导出。
      exported: !local,
      ...(info.container ? { containerName: info.container } : {}),
    });
  };

  const handleVariables = (node: Node): void => {
    for (const list of node.namedChildren) {
      if (list?.type !== "variable_list") continue;
      for (const variable of list.namedChildren) {
        if (variable?.type !== "variable") continue;
        const name = variable.childForFieldName("name")?.text.trim();
        if (!name) continue;
        collector.add({
          name,
          kind: "variable",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          signature: declarationSignature(source, node),
          exported: node.type !== "local_variable_declaration" && !name.startsWith("_"),
        });
      }
    }
  };

  for (const child of root.namedChildren) {
    if (!child) continue;
    if (child.type === "function_definition_statement") {
      handleFunction(child, false);
      continue;
    }
    if (child.type === "local_function_definition_statement") {
      handleFunction(child, true);
      continue;
    }
    if (LOCAL_VARIABLE_TYPES.has(child.type)) {
      handleVariables(child);
    }
  }

  return { symbols: collector.symbols, imports, references: [] };
}
