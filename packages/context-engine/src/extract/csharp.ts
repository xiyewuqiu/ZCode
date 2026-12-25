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
 * C# 符号提取。
 *
 * 节点形状（tree-sitter-c-sharp，实测）：
 * - 类型声明 `class_declaration/struct_declaration/interface_declaration/enum_declaration/
 *   record_declaration` 都带 `name` 字段；
 * - 成员在 `declaration_list` 里，`field_declaration` 内部是
 *   `variable_declaration > variable_declarator name:`；
 * - `///` XML 文档注释是 `comment` 节点，`findLeadingDocStartLine` 可直接复用。
 */

const TYPE_DECLARATIONS = new Map<string, "class" | "interface" | "enum">([
  ["class_declaration", "class"],
  ["struct_declaration", "class"],
  ["record_declaration", "class"],
  ["record_struct_declaration", "class"],
  ["interface_declaration", "interface"],
  ["enum_declaration", "enum"],
]);

const MODIFIER_TYPES = new Set(["modifier"]);
const CONTAINER_TYPES = new Set(["declaration_list", "class_body", "interface_body", "enum_body"]);
const MEMBER_FUNCTION_TYPES = new Set([
  "method_declaration",
  "constructor_declaration",
  "destructor_declaration",
  "operator_declaration",
  "conversion_operator_declaration",
]);
const PROPERTY_TYPES = new Set(["property_declaration"]);
const FIELD_TYPES = new Set(["field_declaration", "event_field_declaration"]);

export function extractCsharp(root: Node, source: string): ExtractResult {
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

  const hasModifier = (node: Node, keyword: string): boolean => {
    for (const child of node.namedChildren) {
      if (child && MODIFIER_TYPES.has(child.type) && child.text.trim() === keyword) {
        return true;
      }
    }
    return false;
  };

  const handleField = (node: Node, container: string): void => {
    for (const child of node.namedChildren) {
      if (child?.type !== "variable_declaration") continue;
      for (const declarator of child.namedChildren) {
        if (declarator?.type !== "variable_declarator") continue;
        const name = declarator.childForFieldName("name")?.text.trim();
        if (!name) continue;
        collector.add({
          name,
          kind: "variable",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(findLeadingDocStartLine(node)
            ? { docStartLine: findLeadingDocStartLine(node) }
            : {}),
          signature: declarationSignature(source, node),
          exported: hasModifier(node, "public"),
          containerName: container,
        });
      }
    }
  };

  const handleMember = (node: Node, container: string): void => {
    if (FIELD_TYPES.has(node.type)) {
      handleField(node, container);
      return;
    }
    if (PROPERTY_TYPES.has(node.type)) {
      const name = readName(node);
      if (!name) return;
      collector.add({
        name,
        kind: "variable",
        startLine: startLineOf(node),
        endLine: endLineOf(node),
        ...(findLeadingDocStartLine(node)
          ? { docStartLine: findLeadingDocStartLine(node) }
          : {}),
        signature: declarationSignature(source, node),
        exported: hasModifier(node, "public"),
        containerName: container,
      });
      return;
    }
    if (!MEMBER_FUNCTION_TYPES.has(node.type)) return;
    const name = readName(node);
    if (!name) return;
    const nameNode = node.childForFieldName("name");
    collector.add({
      name,
      kind: "method",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(findLeadingDocStartLine(node) ? { docStartLine: findLeadingDocStartLine(node) } : {}),
      signature:
        nameNode && node.type === "method_declaration"
          ? memberSignature(source, node, nameNode)
          : declarationSignature(source, node),
      exported: hasModifier(node, "public"),
      containerName: container,
    });
  };

  const handleType = (node: Node): void => {
    const kind = TYPE_DECLARATIONS.get(node.type);
    const name = readName(node);
    if (!kind || !name) return;
    collector.add({
      name,
      kind,
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(findLeadingDocStartLine(node) ? { docStartLine: findLeadingDocStartLine(node) } : {}),
      signature: declarationSignature(source, node),
      exported: hasModifier(node, "public"),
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
    if (node.type === "using_directive") {
      for (const part of node.namedChildren) {
        if (part?.type === "identifier" || part?.type === "qualified_name") {
          addImport(part.text);
        }
      }
      return;
    }
    if (TYPE_DECLARATIONS.has(node.type)) {
      handleType(node);
      return;
    }
    if (
      node.type === "namespace_declaration" ||
      node.type === "file_scoped_namespace_declaration"
    ) {
      for (const child of node.namedChildren) {
        if (child) visit(child);
      }
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child);
  }

  return { symbols: collector.symbols, imports, references: [] };
}
