import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  cleanSignature,
  endLineOf,
  findFirstDescendant,
  signatureSlice,
  startLineOf,
  unquoteSpecifier,
  type ExtractResult,
} from "./shared.js";

/**
 * Dart / Flutter 符号提取。
 *
 * 关键 grammar 事实（tree-sitter-dart，实测，不要凭直觉改）：
 * 1. `function_signature` 与 `function_body` 是**兄弟节点**，不是一个整体：
 *    方法/顶层函数的结束行必须取紧随其后的 `function_body`，否则符号跨度只剩签名那一行；
 * 2. `annotation` 是 class/member 的**子节点或前一个兄弟**：类起始行天然包含注解，
 *    成员的起始行需要回溯前导 `annotation` 兄弟；
 * 3. `part` / `part of` 是 `part_directive` / `part_of_directive`，不是 import；
 * 4. 构造函数是 `declaration > constructor_signature`（`const` 版本是
 *    `constant_constructor_signature`），没有 `function_body` 兄弟；
 * 5. 字段是 `declaration` 里的 `initialized_identifier_list > initialized_identifier`。
 */

const SIGNATURE_TYPES = new Set([
  "function_signature",
  "getter_signature",
  "setter_signature",
  "factory_constructor_signature",
]);
const CONSTRUCTOR_TYPES = new Set([
  "constructor_signature",
  "constant_constructor_signature",
  "factory_constructor_signature",
]);
const SIGNATURE_WRAPPERS = new Set(["method_signature"]);
const ANNOTATION = "annotation";
const DOC_COMMENT_TYPES = new Set(["documentation_comment", "comment"]);
const CONTAINER_BODY_TYPES = new Set(["class_body", "extension_body", "enum_body"]);
const CLASS_LIKE_TYPES = new Set([
  "class_definition",
  "mixin_declaration",
  "enum_declaration",
  "extension_declaration",
  "extension_type_declaration",
]);

export function extractDart(root: Node, source: string): ExtractResult {
  const collector = new SymbolCollector();
  const imports: string[] = [];
  const seenImports = new Set<string>();

  const addImport = (value: string): void => {
    const specifier = unquoteSpecifier(value);
    if (!specifier || seenImports.has(specifier) || imports.length >= MAX_IMPORTS_PER_FILE) {
      return;
    }
    seenImports.add(specifier);
    imports.push(specifier);
  };

  const readDirective = (node: Node): void => {
    const library = findFirstDescendant(
      node,
      new Set(["uri", "string_literal"]),
      3,
    );
    if (library) {
      const literal = library.type === "string_literal" ? library : findFirstDescendant(library, new Set(["string_literal"]), 1);
      addImport(literal?.text ?? library.text);
    }
  };

  const handleDeclaration = (node: Node, container: string): void => {
    const initList = findFirstDescendant(
      node,
      new Set(["initialized_identifier_list"]),
      2,
    );
    if (initList) {
      for (const item of initList.namedChildren) {
        if (item?.type !== "initialized_identifier") continue;
        const name = item.namedChildren.find((child): child is Node =>
          Boolean(child && child.type === "identifier"),
        )?.text.trim();
        if (!name) continue;
        collector.add({
          name,
          kind: "variable",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          signature: signatureSlice(source, node.startIndex, item.endIndex),
          exported: !name.startsWith("_"),
          containerName: container,
        });
      }
      return;
    }
    const constructor = findFirstDescendant(node, CONSTRUCTOR_TYPES, 2);
    if (constructor) {
      const name = constructor.childForFieldName("name")?.text.trim() || container;
      collector.add({
        name,
        kind: "method",
        startLine: startLineOf(node),
        endLine: endLineOf(node),
        signature: signatureSlice(source, node.startIndex, constructor.endIndex),
        exported: !name.startsWith("_"),
        containerName: container,
      });
      return;
    }
    const signature = findFirstDescendant(node, SIGNATURE_TYPES, 2);
    if (signature) handleFunctionLike(node, container, signature);
  };

  const handleFunctionLike = (
    node: Node,
    container: string | null,
    signatureOverride?: Node,
  ): void => {
    const signatureNode = signatureOverride ?? unwrapSignature(node);
    const name = signatureNode.childForFieldName("name")?.text.trim();
    if (!name) return;
    // 起始行回溯前导注解兄弟（注解在类体内是 method_signature 的前一个兄弟）。
    let firstNode: Node = node;
    while (firstNode.previousSibling?.type === ANNOTATION) {
      firstNode = firstNode.previousSibling;
    }
    // Dart 把签名和函数体拆成兄弟；两者间的注释也是命名节点，只跳过注释，不能跨过下一条声明。
    let body = node.nextNamedSibling;
    while (body && DOC_COMMENT_TYPES.has(body.type)) body = body.nextNamedSibling;
    const docStartLine = docStartForDart(firstNode);
    collector.add({
      name,
      kind: container ? "method" : "function",
      startLine: startLineOf(firstNode),
      endLine: endLineOf(body?.type === "function_body" ? body : node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: cleanSignature(node.text),
      exported: !name.startsWith("_"),
      ...(container ? { containerName: container } : {}),
    });
  };

  const handleClassLike = (node: Node): void => {
    const name =
      node.childForFieldName("name")?.text.trim() ?? firstIdentifierOf(node);
    if (!name) return;
    const kind =
      node.type === "enum_declaration"
        ? "enum"
        : node.type === "mixin_declaration"
          ? "interface"
          : node.type === "extension_type_declaration"
            ? "type"
            : "class";
    collector.add({
      name,
      kind,
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartForDart(node) ? { docStartLine: docStartForDart(node) } : {}),
      signature: signatureSlice(source, node.startIndex, bodyStartIndex(node)),
      exported: !name.startsWith("_"),
    });
    const body =
      node.childForFieldName("body") ??
      node.namedChildren.find((child): child is Node =>
        Boolean(child && CONTAINER_BODY_TYPES.has(child.type)),
      );
    if (!body) return;
    const children = body.namedChildren;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!child) continue;
      if (child.type === "declaration") {
        handleDeclaration(child, name);
        continue;
      }
      if (SIGNATURE_WRAPPERS.has(child.type) || SIGNATURE_TYPES.has(child.type)) {
        handleFunctionLike(child, name);
        continue;
      }
      if (child.type === "function_body") {
        // 已被签名节点合并，跳过避免重复。
        continue;
      }
    }
  };

  const visit = (node: Node): void => {
    if (node.type === "import_or_export") {
      readDirective(node);
      return;
    }
    if (node.type === "type_alias") {
      const nameNode = node.namedChildren.find((child): child is Node =>
        Boolean(child && child.type === "type_identifier"),
      );
      const name = nameNode?.text.trim();
      if (name) {
        collector.add({
          name,
          kind: "type",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          signature: signatureSlice(source, node.startIndex, node.endIndex),
          exported: !name.startsWith("_"),
        });
      }
      return;
    }
    if (CLASS_LIKE_TYPES.has(node.type)) {
      handleClassLike(node);
      return;
    }
    if (node.type === "function_signature") {
      handleFunctionLike(node, null);
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child);
  }

  return { symbols: collector.symbols, imports, references: [] };
}

function unwrapSignature(node: Node): Node {
  if (!SIGNATURE_WRAPPERS.has(node.type)) return node;
  for (const child of node.namedChildren) {
    if (child && SIGNATURE_TYPES.has(child.type)) return child;
  }
  return node;
}

function firstIdentifierOf(node: Node): string | null {
  for (const child of node.namedChildren) {
    if (child?.type === "identifier") return child.text.trim();
  }
  return null;
}

function bodyStartIndex(node: Node): number {
  for (const child of node.namedChildren) {
    if (child && CONTAINER_BODY_TYPES.has(child.type)) return child.startIndex;
  }
  return node.endIndex;
}

/** Dart 的 `///` 文档注释是 `documentation_comment`；前导注解会夹在注释与声明之间。 */
function docStartForDart(node: Node): number | undefined {
  let cursor = node;
  let sibling = cursor.previousSibling;
  let topRow = cursor.startPosition.row;
  let found = false;
  while (sibling) {
    if (sibling.type === ANNOTATION) {
      topRow = sibling.startPosition.row;
      sibling = sibling.previousSibling;
      continue;
    }
    if (!DOC_COMMENT_TYPES.has(sibling.type)) break;
    if (topRow - sibling.endPosition.row > 1) break;
    found = true;
    topRow = sibling.startPosition.row;
    sibling = sibling.previousSibling;
  }
  return found ? topRow + 1 : undefined;
}
