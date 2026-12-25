import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  endLineOf,
  findLeadingDocStartLine,
  signatureBeforeFirst,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

/**
 * Kotlin 符号提取。
 *
 * 节点形状（tree-sitter-kotlin，实测，注意该 grammar 不给 name 字段）：
 * - `class_declaration` 的名是第一个 `type_identifier` 直接子节点；
 *   `enum class` 的 body 是 `enum_class_body`，`data class` 只是 `class_modifier`；
 * - `function_declaration` 的名是第一个 `simple_identifier`；
 * - `property_declaration > variable_declaration > simple_identifier` 是变量名；
 * - `object_declaration`/`companion_object` 也承载体，方法容器取最近的类名；
 * - body 不是字段，签名用 `signatureBeforeFirst` 截到 `function_body`。
 */

const BODY_TYPES = new Set(["class_body", "enum_class_body", "function_body"]);
const MODIFIER_TYPES = new Set(["modifiers"]);

export function extractKotlin(root: Node, source: string): ExtractResult {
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

  const isNonPublic = (node: Node): boolean => {
    for (const child of node.namedChildren) {
      if (child && MODIFIER_TYPES.has(child.type) && /\b(private|protected|internal)\b/u.test(child.text)) {
        return true;
      }
    }
    return false;
  };

  const readDeclarationName = (node: Node, preferred: ReadonlySet<string>): string | null => {
    for (const child of node.namedChildren) {
      if (child && preferred.has(child.type)) return child.text.trim();
    }
    return null;
  };

  const readClassName = (node: Node): string | null =>
    readDeclarationName(node, new Set(["type_identifier"]));

  const handleFunction = (node: Node, container: string | null): void => {
    const name = readDeclarationName(node, new Set(["simple_identifier"]));
    if (!name) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: container ? "method" : "function",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: signatureBeforeFirst(source, node, BODY_TYPES),
      exported: !isNonPublic(node),
      ...(container ? { containerName: container } : {}),
    });
  };

  const handleProperty = (node: Node, container: string): void => {
    const variable = node.namedChildren.find((child): child is Node =>
      Boolean(child && child.type === "variable_declaration"),
    );
    const target = variable ?? node;
    const name = readDeclarationName(target, new Set(["simple_identifier"]));
    if (!name) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: "variable",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: signatureBeforeFirst(source, node, new Set(["integer_literal"])),
      exported: !isNonPublic(node),
      containerName: container,
    });
  };

  const handleClass = (node: Node): void => {
    const name = readClassName(node);
    if (!name) return;
    const isEnum =
      node.namedChildren.some((child) => child?.type === "enum_class_body") ||
      node.namedChildren.some(
        (child) => child?.type === "modifiers" && /\benum\b/u.test(child.text),
      );
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: isEnum ? "enum" : "class",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: signatureBeforeFirst(source, node, BODY_TYPES),
      exported: !isNonPublic(node),
    });
    const body = node.namedChildren.find((child): child is Node =>
      Boolean(child && (child.type === "class_body" || child.type === "enum_class_body")),
    );
    if (body) {
      for (const child of body.namedChildren) {
        if (child) visit(child, name);
      }
    }
  };

  const visit = (node: Node, container: string | null): void => {
    switch (node.type) {
      case "class_declaration":
      case "object_declaration":
        handleClass(node);
        return;
      case "companion_object": {
        const body = node.namedChildren.find((child): child is Node =>
          Boolean(child && child.type === "class_body"),
        );
        if (body) {
          for (const child of body.namedChildren) {
            if (child) visit(child, container);
          }
        }
        return;
      }
      case "function_declaration":
        handleFunction(node, container);
        return;
      case "property_declaration":
        if (container) handleProperty(node, container);
        return;
      case "import_list":
        for (const header of node.namedChildren) {
          if (header?.type !== "import_header") continue;
          const specifier = header.text
            .replace(/^import\s+/u, "")
            .replace(/\s+as\s+[\s\S]*$/u, "")
            .replace(/\.\*$/u, "")
            .replace(/\s+/gu, "")
            .trim();
          if (specifier) addImport(specifier);
        }
        return;
      default:
        return;
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child, null);
  }

  return { symbols: collector.symbols, imports, references: [] };
}
