import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  endLineOf,
  findLeadingDocStartLine,
  signatureBeforeFirst,
  signatureSlice,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

/**
 * Scala 符号提取。
 *
 * 节点形状（tree-sitter-scala 0.1.13，实测）：
 * - `class_definition`（含 `case class`）`name:` + `body: template_body`；
 * - `trait_definition` → interface；`object_definition` → class；
 * - `function_definition`（有体）与 `function_declaration`（trait 抽象方法）；
 * - `val_definition/var_definition pattern:`；
 * - 该版本 grammar 不认识 `enum`（解析成 ERROR），遇到就跳过，绝不抛错。
 */

const TYPE_DEFINITIONS = new Map<string, "class" | "interface">([
  ["class_definition", "class"],
  ["trait_definition", "interface"],
  ["object_definition", "class"],
]);
const FUNCTION_TYPES = new Set(["function_definition", "function_declaration"]);
const VALUE_TYPES = new Set(["val_definition", "var_definition"]);
const TEMPLATE_BODY_TYPES = new Set(["template_body"]);
const MODIFIER_TYPES = new Set(["modifiers"]);

export function extractScala(root: Node, source: string): ExtractResult {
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
      if (
        child &&
        MODIFIER_TYPES.has(child.type) &&
        /\b(private|protected)\b/u.test(child.text)
      ) {
        return true;
      }
    }
    return false;
  };

  const handleFunction = (node: Node, container: string | null): void => {
    const name = node.childForFieldName("name")?.text.trim();
    if (!name) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: container ? "method" : "function",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: signatureBeforeFirst(source, node, new Set(["template_body"])),
      exported: !isNonPublic(node),
      ...(container ? { containerName: container } : {}),
    });
  };

  const handleValue = (node: Node, container: string): void => {
    const pattern = node.childForFieldName("pattern");
    const name = pattern?.type === "identifier" ? pattern.text.trim() : null;
    if (!name) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: "variable",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: signatureSlice(source, node.startIndex, pattern ? pattern.endIndex : node.endIndex),
      exported: !isNonPublic(node),
      containerName: container,
    });
  };

  const handleTypeDefinition = (node: Node): void => {
    const kind = TYPE_DEFINITIONS.get(node.type);
    const name = node.childForFieldName("name")?.text.trim();
    if (!kind || !name) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind,
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: signatureBeforeFirst(source, node, TEMPLATE_BODY_TYPES),
      exported: !isNonPublic(node),
    });
    const body = node.childForFieldName("body");
    if (!body) return;
    for (const child of body.namedChildren) {
      if (child) handleMember(child, name);
    }
  };

  const handleMember = (node: Node, container: string): void => {
    if (FUNCTION_TYPES.has(node.type)) {
      handleFunction(node, container);
      return;
    }
    if (VALUE_TYPES.has(node.type)) {
      handleValue(node, container);
    }
  };

  const visit = (node: Node): void => {
    if (node.type === "import_declaration") {
      const path = node.childForFieldName("path") ?? node.namedChildren[0];
      if (path) {
        addImport(
          path.text
            .replace(/^import\s+/u, "")
            .replace(/\{[\s\S]*$/u, "")
            .replace(/\s+/gu, "")
            .trim(),
        );
      }
      return;
    }
    if (TYPE_DEFINITIONS.has(node.type)) {
      handleTypeDefinition(node);
      return;
    }
    if (FUNCTION_TYPES.has(node.type)) {
      handleFunction(node, null);
      return;
    }
    if (VALUE_TYPES.has(node.type)) {
      // 顶层 val/var 归为变量，不挂 container。
      handleValue(node, "");
      return;
    }
    if (node.type === "type_definition") {
      const name = node.childForFieldName("name")?.text.trim();
      if (name) {
        collector.add({
          name,
          kind: "type",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          signature: signatureSlice(source, node.startIndex, node.endIndex),
          exported: !isNonPublic(node),
        });
      }
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child);
  }

  return { symbols: collector.symbols, imports, references: [] };
}
