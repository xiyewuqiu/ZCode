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
 * Swift 符号提取。
 *
 * 节点形状（tree-sitter-swift，实测）：
 * - class/struct/enum/extension/actor 都是 `class_declaration`，靠
 *   `declaration_kind` 字段区分；`extension` 的 name 是 `user_type`；
 * - `protocol_declaration name:`，协议方法在 `protocol_body` 里是
 *   `protocol_function_declaration name:`；
 * - 属性是 `property_declaration > pattern > bound_identifier: (simple_identifier)`；
 * - 方法/构造是 `function_declaration` / `init_declaration`；
 * - body 是 `body:` 字段（class_body/function_body），签名可用 declarationSignature，
 *   但为了兼容 `-> Type` 结构与无 body 的声明，统一截到 body。
 */

const MODIFIER_TYPES = new Set(["modifiers"]);
const BODY_TYPES = new Set(["class_body", "enum_class_body", "protocol_body", "function_body"]);
const PROPERTY_NAME_PATTERN = new Set(["pattern"]);

export function extractSwift(root: Node, source: string): ExtractResult {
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

  const isPublic = (node: Node): boolean => {
    for (const child of node.namedChildren) {
      if (child && MODIFIER_TYPES.has(child.type) && /\b(public|open)\b/u.test(child.text)) {
        return true;
      }
    }
    return false;
  };

  const readPatternName = (node: Node): string | null => {
    for (const child of node.namedChildren) {
      if (!child || !PROPERTY_NAME_PATTERN.has(child.type)) continue;
      const bound = child.namedChildren.find((grand): grand is Node =>
        Boolean(grand && grand.type === "simple_identifier"),
      );
      if (bound) return bound.text.trim();
    }
    return null;
  };

  const handleType = (node: Node): void => {
    const name =
      node.childForFieldName("name")?.text.trim() ??
      node.namedChildren.find((child): child is Node =>
        Boolean(child && child.type === "user_type"),
      )?.text.trim();
    if (!name) return;
    const declarationKind = node.childForFieldName("declaration_kind")?.text.trim() ?? "class";
    const kind = declarationKind === "enum" ? "enum" : "class";
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind,
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: signatureBeforeFirst(source, node, BODY_TYPES),
      exported: isPublic(node),
    });
    const body = node.childForFieldName("body");
    if (!body) return;
    for (const child of body.namedChildren) {
      if (child) handleMember(child, name);
    }
  };

  const handleMember = (node: Node, container: string): void => {
    switch (node.type) {
      case "function_declaration":
      case "protocol_function_declaration": {
        const name = node.childForFieldName("name")?.text.trim();
        if (!name) return;
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "method",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: signatureBeforeFirst(source, node, BODY_TYPES),
          exported: isPublic(node),
          containerName: container,
        });
        return;
      }
      case "init_declaration":
      case "deinit_declaration": {
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name: node.type === "init_declaration" ? "init" : "deinit",
          kind: "method",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: signatureBeforeFirst(source, node, BODY_TYPES),
          exported: isPublic(node),
          containerName: container,
        });
        return;
      }
      case "property_declaration": {
        const name = readPatternName(node);
        if (!name) return;
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "variable",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: signatureBeforeFirst(source, node, new Set(["function_body"])),
          exported: isPublic(node),
          containerName: container,
        });
        return;
      }
      default:
        return;
    }
  };

  const visit = (node: Node): void => {
    if (node.type === "import_declaration") {
      const specifier = node.text
        .replace(/^import\s+(?:class\s+|struct\s+|func\s+|enum\s+|protocol\s+)?/u, "")
        .trim();
      if (specifier) addImport(specifier);
      return;
    }
    if (node.type === "class_declaration" || node.type === "protocol_declaration") {
      if (node.type === "protocol_declaration") {
        const name = node.childForFieldName("name")?.text.trim();
        if (name) {
          const docStartLine = findLeadingDocStartLine(node);
          collector.add({
            name,
            kind: "interface",
            startLine: startLineOf(node),
            endLine: endLineOf(node),
            ...(docStartLine ? { docStartLine } : {}),
            signature: signatureBeforeFirst(source, node, BODY_TYPES),
            exported: isPublic(node),
          });
          const body = node.childForFieldName("body");
          if (body) {
            for (const child of body.namedChildren) {
              if (child) handleMember(child, name);
            }
          }
        }
        return;
      }
      handleType(node);
      return;
    }
    if (node.type === "function_declaration") {
      const name = node.childForFieldName("name")?.text.trim();
      if (name) {
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "function",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: signatureBeforeFirst(source, node, BODY_TYPES),
          exported: isPublic(node),
        });
      }
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child);
  }

  return { symbols: collector.symbols, imports, references: [] };
}
