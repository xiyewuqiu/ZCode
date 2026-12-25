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
 * Java 符号提取。
 *
 * 节点形状（tree-sitter-java，实测）：
 * - `class_declaration/interface_declaration/enum_declaration/record_declaration` 都带 `name` 字段；
 * - 成员在 `class_body/interface_body/enum_body` 里；
 * - `field_declaration` 的声明符是 `variable_declarator name:`；
 * - 注解属于 `modifiers` 子节点，因此声明起始行天然包含注解行。
 */

const TYPE_DECLARATIONS = new Map<string, "class" | "interface" | "enum">([
  ["class_declaration", "class"],
  ["interface_declaration", "interface"],
  ["enum_declaration", "enum"],
  ["record_declaration", "class"],
]);

const MODIFIER_TYPES = new Set(["modifiers"]);
const BODY_TYPES = new Set(["class_body", "interface_body", "enum_body"]);
const MEMBER_FUNCTION_TYPES = new Set(["method_declaration", "constructor_declaration"]);
const FIELD_TYPES = new Set(["field_declaration"]);

export function extractJava(root: Node, source: string): ExtractResult {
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
      if (child && MODIFIER_TYPES.has(child.type) && /\bpublic\b/u.test(child.text)) {
        return true;
      }
    }
    return false;
  };

  const readDeclaratorName = (field: Node): string | null => {
    for (const child of field.namedChildren) {
      if (child?.type !== "variable_declarator") continue;
      const name = child.childForFieldName("name")?.text.trim();
      if (name) return name;
    }
    return null;
  };

  const handleMember = (node: Node, container: string): void => {
    if (FIELD_TYPES.has(node.type)) {
      const name = readDeclaratorName(node);
      if (!name) return;
      collector.add({
        name,
        kind: "variable",
        startLine: startLineOf(node),
        endLine: endLineOf(node),
        ...(docStart(node) ? { docStartLine: docStart(node) } : {}),
        signature: declarationSignature(source, node),
        exported: isPublic(node),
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
      ...(docStart(node) ? { docStartLine: docStart(node) } : {}),
      signature: nameNode
        ? memberSignature(source, node, nameNode)
        : declarationSignature(source, node),
      // 接口方法没有修饰符时也是 public，按容器类型放宽，避免导出符号全部丢失。
      exported: isPublic(node) || !hasBody(node),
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
      ...(docStart(node) ? { docStartLine: docStart(node) } : {}),
      signature: declarationSignature(source, node),
      exported: isPublic(node),
    });
    const body = node.namedChildren.find((child): child is Node =>
      Boolean(child && BODY_TYPES.has(child.type)),
    );
    if (!body) return;
    for (const member of body.namedChildren) {
      if (member) handleMember(member, name);
    }
  };

  for (const child of root.namedChildren) {
    if (!child) continue;
    if (child.type === "import_declaration") {
      for (const part of child.namedChildren) {
        if (part?.type === "scoped_identifier" || part?.type === "identifier") {
          addImport(part.text);
        }
      }
      continue;
    }
    if (TYPE_DECLARATIONS.has(child.type)) {
      handleType(child);
    }
  }

  return { symbols: collector.symbols, imports, references: [] };
}

function docStart(node: Node): number | undefined {
  return findLeadingDocStartLine(node);
}

function hasBody(node: Node): boolean {
  return node.childForFieldName("body") !== null;
}
