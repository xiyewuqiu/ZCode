import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  signatureBeforeFirst,
  signatureSlice,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

/**
 * C / C++ 符号提取（同一 grammar，`c` 复用 cpp 超集）。
 *
 * 节点形状（tree-sitter-cpp，实测）：
 * - `namespace_definition` 内是 `declaration_list`；
 * - `class_specifier/struct_specifier/union_specifier` 的成员在 `field_declaration_list`；
 * - 函数名藏在 `function_declarator > declarator`（可能是
 *   `identifier/field_identifier/qualified_identifier`，指针/引用还会有 `pointer_declarator`）；
 * - `type_definition`（typedef）把 struct/enum 与 `declarator: type_identifier` 组合；
 * - 头文件包含是 `preproc_include path:`。
 */

const BODY_CONTAINER_TYPES = new Set(["field_declaration_list", "declaration_list"]);
const FUNCTION_BODY_TYPES = new Set(["compound_statement", "field_declaration_list"]);
const NAME_NODE_TYPES = new Set(["identifier", "field_identifier", "qualified_identifier"]);

export function extractCpp(root: Node, source: string): ExtractResult {
  const collector = new SymbolCollector();
  const imports: string[] = [];
  const seenImports = new Set<string>();

  const addImport = (value: string): void => {
    const specifier = value.trim().replace(/^["']|["']$/g, "");
    if (!specifier || seenImports.has(specifier) || imports.length >= MAX_IMPORTS_PER_FILE) {
      return;
    }
    seenImports.add(specifier);
    imports.push(specifier);
  };

  const readFunctionName = (declarator: Node | null): string | null => {
    let cursor = declarator;
    while (cursor) {
      if (NAME_NODE_TYPES.has(cursor.type)) {
        if (cursor.type === "qualified_identifier") {
          return cursor.childForFieldName("name")?.text.trim() ?? null;
        }
        return cursor.text.trim() || null;
      }
      const next = cursor.childForFieldName("declarator") ?? cursor.childForFieldName("name");
      if (!next) return null;
      cursor = next;
    }
    return null;
  };

  const addSymbol = (
    name: string,
    kind: "class" | "enum" | "function" | "method" | "variable",
    node: Node,
    container: string | null,
    signature: string,
    exported: boolean,
  ): void => {
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind,
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature,
      exported,
      ...(container ? { containerName: container } : {}),
    });
  };

  const handleTypeSpecifier = (node: Node): void => {
    const name = node.childForFieldName("name")?.text.trim();
    if (!name) return;
    addSymbol(
      name,
      node.type === "enum_specifier" ? "enum" : "class",
      node,
      null,
      declarationSignature(source, node),
      true,
    );
    if (node.type === "enum_specifier") return;
    const body = node.namedChildren.find((child): child is Node =>
      Boolean(child && BODY_CONTAINER_TYPES.has(child.type)),
    );
    if (!body) return;
    for (const member of body.namedChildren) {
      if (member) handleMember(member, name);
    }
  };

  const handleMember = (node: Node, container: string): void => {
    if (node.type === "field_declaration") {
      const declarator = node.childForFieldName("declarator");
      if (declarator?.type === "function_declarator") {
        const name = readFunctionName(declarator);
        if (name) {
          addSymbol(
            name,
            "method",
            node,
            container,
            declarationSignature(source, node),
            true,
          );
        }
        return;
      }
      const name =
        declarator?.text.trim() ?? node.childForFieldName("declarator")?.text.trim() ?? null;
      if (name) {
        addSymbol(name, "variable", node, container, declarationSignature(source, node), false);
      }
      return;
    }
    if (node.type === "declaration") {
      const declarator = node.childForFieldName("declarator");
      if (declarator?.type === "function_declarator") {
        const name = readFunctionName(declarator);
        if (name) {
          addSymbol(
            name,
            container ? "method" : "function",
            node,
            container,
            declarationSignature(source, node),
            true,
          );
        }
      }
      return;
    }
    if (node.type === "function_definition") {
      handleFunction(node, container);
    }
  };

  const handleFunction = (node: Node, container: string | null): void => {
    const name = readFunctionName(node.childForFieldName("declarator"));
    if (!name) return;
    addSymbol(
      name,
      container ? "method" : "function",
      node,
      container,
      signatureBeforeFirst(source, node, FUNCTION_BODY_TYPES),
      true,
    );
  };

  const visit = (node: Node, container: string | null): void => {
    switch (node.type) {
      case "namespace_definition": {
        const body = node.namedChildren.find((child): child is Node =>
          Boolean(child && BODY_CONTAINER_TYPES.has(child.type)),
        );
        if (!body) return;
        for (const child of body.namedChildren) {
          if (child) visit(child, container);
        }
        return;
      }
      case "class_specifier":
      case "struct_specifier":
      case "union_specifier":
      case "enum_specifier":
        handleTypeSpecifier(node);
        return;
      case "function_definition":
        handleFunction(node, container);
        return;
      case "declaration":
        handleMember(node, container ?? "");
        return;
      case "type_definition": {
        const declarator = node.childForFieldName("declarator");
        const typeNode = node.childForFieldName("type");
        const name = declarator?.text.trim();
        if (name && typeNode && declarator) {
          addSymbol(
            name,
            typeNode.type === "enum_specifier" ? "enum" : "class",
            node,
            null,
            signatureSlice(source, node.startIndex, declarator.endIndex),
            true,
          );
        }
        return;
      }
      case "preproc_include": {
        const path = node.childForFieldName("path");
        if (path) addImport(path.text);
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
