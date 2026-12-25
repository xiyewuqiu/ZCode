import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  memberSignature,
  readName,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

/**
 * PHP 符号提取。
 *
 * 节点形状（tree-sitter-php，实测）：
 * - 类型名是 `name` 字段（`readName` 可用）；方法/函数同名字段；
 * - 类成员在 `declaration_list`；属性是
 *   `property_declaration > property_element name: (variable_name (name))`，需要去掉 `$`；
 * - `use` 是 `namespace_use_declaration > namespace_use_clause > qualified_name`；
 * - enum case 不单独产符号（枚举本身已覆盖）。
 */

const TYPE_DECLARATIONS = new Map<string, "class" | "interface" | "enum">([
  ["class_declaration", "class"],
  ["interface_declaration", "interface"],
  ["trait_declaration", "interface"],
  ["enum_declaration", "enum"],
]);

const VISIBILITY_TYPES = new Set(["visibility_modifier"]);
const CONTAINER_TYPES = new Set(["declaration_list"]);
const FUNCTION_TYPES = new Set(["method_declaration", "function_definition"]);

export function extractPhp(root: Node, source: string): ExtractResult {
  const collector = new SymbolCollector();
  const imports: string[] = [];
  const seenImports = new Set<string>();

  const addImport = (value: string): void => {
    const specifier = value.trim().replace(/^\\+/u, "");
    if (!specifier || seenImports.has(specifier) || imports.length >= MAX_IMPORTS_PER_FILE) {
      return;
    }
    seenImports.add(specifier);
    imports.push(specifier);
  };

  const isNonPublic = (node: Node): boolean => {
    for (const child of node.namedChildren) {
      if (child && VISIBILITY_TYPES.has(child.type)) {
        const text = child.text.trim();
        if (text === "private" || text === "protected") return true;
      }
    }
    return false;
  };

  const handleProperty = (node: Node, container: string): void => {
    for (const element of node.namedChildren) {
      if (element?.type !== "property_element") continue;
      const raw = element.childForFieldName("name")?.text.trim();
      if (!raw) continue;
      const name = raw.replace(/^\$/u, "");
      if (!name) continue;
      collector.add({
        name,
        kind: "variable",
        startLine: startLineOf(node),
        endLine: endLineOf(node),
        signature: declarationSignature(source, node),
        exported: !isNonPublic(node),
        containerName: container,
      });
    }
  };

  const handleMember = (node: Node, container: string): void => {
    if (node.type === "property_declaration") {
      handleProperty(node, container);
      return;
    }
    if (node.type === "const_declaration") {
      for (const element of node.namedChildren) {
        if (element?.type !== "const_element") continue;
        const name = element.childForFieldName("name")?.text.trim();
        if (name) {
          collector.add({
            name,
            kind: "variable",
            startLine: startLineOf(node),
            endLine: endLineOf(node),
            signature: declarationSignature(source, node),
            exported: true,
            containerName: container,
          });
        }
      }
      return;
    }
    if (!FUNCTION_TYPES.has(node.type)) return;
    const name = readName(node);
    if (!name) return;
    const nameNode = node.childForFieldName("name");
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: "method",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: nameNode
        ? memberSignature(source, node, nameNode)
        : declarationSignature(source, node),
      exported: !isNonPublic(node),
      containerName: container,
    });
  };

  const handleType = (node: Node): void => {
    const kind = TYPE_DECLARATIONS.get(node.type);
    const name = readName(node);
    if (!kind || !name) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind,
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: declarationSignature(source, node),
      exported: true,
    });
    const body = node.namedChildren.find((child): child is Node =>
      Boolean(child && CONTAINER_TYPES.has(child.type)),
    );
    if (!body) return;
    for (const member of body.namedChildren) {
      if (member) handleMember(member, name);
    }
  };

  const visit = (node: Node): void => {
    if (node.type === "namespace_use_declaration") {
      for (const clause of node.namedChildren) {
        if (clause?.type !== "namespace_use_clause") continue;
        for (const part of clause.namedChildren) {
          if (part?.type === "qualified_name") addImport(part.text);
        }
      }
      return;
    }
    if (TYPE_DECLARATIONS.has(node.type)) {
      handleType(node);
      return;
    }
    if (node.type === "function_definition") {
      const name = readName(node);
      if (name) {
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "function",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: declarationSignature(source, node),
          exported: true,
        });
      }
      return;
    }
    if (node.type === "namespace_definition") {
      const body = node.namedChildren.find((child): child is Node =>
        Boolean(child && child.type === "compound_statement"),
      );
      if (body) {
        for (const child of body.namedChildren) {
          if (child) visit(child);
        }
      }
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child);
  }

  return { symbols: collector.symbols, imports, references: [] };
}
