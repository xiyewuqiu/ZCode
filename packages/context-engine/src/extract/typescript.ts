import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  cleanSignature,
  collapseWhitespace,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  memberSignature,
  readName,
  startLineOf,
  unquoteSpecifier,
  type ExtractResult,
} from "./shared.js";

const METHOD_NODE_TYPES = new Set(["method_definition", "abstract_method_signature"]);
const DECLARATION_NODE_TYPES = new Set([
  "class_declaration",
  "abstract_class_declaration",
  "function_declaration",
  "generator_function_declaration",
  "function_signature",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
  "lexical_declaration",
  "variable_declaration",
  "internal_module",
  "module",
]);

/** TypeScript / TSX / JavaScript 共用。 */
export function extractTypescript(root: Node, source: string): ExtractResult {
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

  const readModuleSource = (node: Node): void => {
    const sourceNode = node.childForFieldName("source");
    if (sourceNode) {
      addImport(unquoteSpecifier(sourceNode.text));
    }
  };

  const readImportStatement = (node: Node): void => {
    const sourceNode = node.childForFieldName("source");
    if (sourceNode) {
      addImport(unquoteSpecifier(sourceNode.text));
      return;
    }
    // `import x = require("y")` 等变体没有 source 字段，退化到首个字符串子节点。
    for (const child of node.namedChildren) {
      if (child?.type === "string") {
        addImport(unquoteSpecifier(child.text));
        return;
      }
    }
  };

  // 不同 grammar 版本可能不暴露 declaration 字段；按子节点类型兜底。
  const readExportDeclaration = (node: Node): Node | null => {
    const declaration = node.childForFieldName("declaration");
    if (declaration) {
      return declaration;
    }
    for (const child of node.namedChildren) {
      if (child && DECLARATION_NODE_TYPES.has(child.type)) {
        return child;
      }
    }
    return null;
  };

  const handleClass = (node: Node, exported: boolean): void => {
    const name = readName(node);
    if (!name) {
      return;
    }
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: "class",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: declarationSignature(source, node),
      exported,
    });

    const body = node.childForFieldName("body");
    if (!body) {
      return;
    }
    for (const member of body.namedChildren) {
      if (!member || !METHOD_NODE_TYPES.has(member.type)) {
        continue;
      }
      const memberName = readName(member);
      if (!memberName) {
        continue;
      }
      const nameNode = member.childForFieldName("name");
      const rawName = nameNode?.text.trim() ?? "";
      const header = source.slice(member.startIndex, nameNode ? nameNode.startIndex : member.startIndex);
      const nonPublic = rawName.startsWith("#") || /(^|\s)(private|protected)(\s|$)/u.test(header);
      const docStartLine = findLeadingDocStartLine(member);
      collector.add({
        name: memberName,
        kind: "method",
        startLine: startLineOf(member),
        endLine: endLineOf(member),
        ...(docStartLine ? { docStartLine } : {}),
        signature: nameNode ? memberSignature(source, member, nameNode) : declarationSignature(source, member),
        exported: exported && !nonPublic,
        containerName: name,
      });
    }
  };

  const handleVariables = (node: Node, exported: boolean): void => {
    const firstChild = node.namedChildren[0];
    const keyword =
      source.slice(node.startIndex, firstChild ? firstChild.startIndex : node.startIndex).trim() ||
      (node.type === "variable_declaration" ? "var" : "const");

    for (const declarator of node.namedChildren) {
      if (!declarator || declarator.type !== "variable_declarator") {
        continue;
      }
      const nameNode = declarator.childForFieldName("name");
      if (!nameNode || nameNode.type !== "identifier") {
        continue;
      }
      const name = nameNode.text.trim();
      if (!name) {
        continue;
      }
      const valueNode = declarator.childForFieldName("value");
      const typeNode = declarator.childForFieldName("type");
      const annotation = typeNode
        ? collapseWhitespace(source.slice(nameNode.endIndex, typeNode.endIndex))
        : "";
      const signature = cleanSignature(`${keyword} ${name}${annotation}${valueNode ? " = ..." : ""}`);
      const valueSuggestsFunction =
        valueNode !== null &&
        (valueNode.type === "arrow_function" ||
          valueNode.type === "function_expression" ||
          valueNode.type === "generator_function");
      const varDoc = findLeadingDocStartLine(node);
      collector.add({
        name,
        kind: valueSuggestsFunction ? "function" : "variable",
        startLine: startLineOf(declarator),
        endLine: endLineOf(declarator),
        ...(varDoc ? { docStartLine: varDoc } : {}),
        signature,
        exported,
      });
    }
  };

  function handleDeclaration(node: Node, exported: boolean): void {
    switch (node.type) {
      case "class_declaration":
      case "abstract_class_declaration":
        handleClass(node, exported);
        return;
      case "function_declaration":
      case "generator_function_declaration":
      case "function_signature": {
        const name = readName(node);
        if (!name) {
          return;
        }
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "function",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: declarationSignature(source, node),
          exported,
        });
        return;
      }
      case "interface_declaration": {
        const name = readName(node);
        if (!name) {
          return;
        }
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "interface",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: declarationSignature(source, node),
          exported,
        });
        return;
      }
      case "type_alias_declaration": {
        const name = readName(node);
        if (!name) {
          return;
        }
        const docStartLine = findLeadingDocStartLine(node);
        collector.add({
          name,
          kind: "type",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          ...(docStartLine ? { docStartLine } : {}),
          signature: declarationSignature(source, node),
          exported,
        });
        return;
      }
      case "enum_declaration": {
        const name = readName(node);
        if (!name) {
          return;
        }
        collector.add({
          name,
          kind: "enum",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          signature: declarationSignature(source, node),
          exported,
        });
        return;
      }
      case "lexical_declaration":
      case "variable_declaration":
        handleVariables(node, exported);
        return;
      case "internal_module":
      case "module":
        handleNamespace(node);
        return;
      default:
        return;
    }
  }

  function handleNamespace(node: Node): void {
    const body =
      node.childForFieldName("body") ??
      node.namedChildren.find((child) => child?.type === "statement_block") ??
      null;
    if (!body) {
      return;
    }
    for (const child of body.namedChildren) {
      if (!child) {
        continue;
      }
      if (child.type === "import_statement") {
        readImportStatement(child);
        continue;
      }
      if (child.type === "export_statement") {
        readModuleSource(child);
        const declaration = readExportDeclaration(child);
        if (declaration) {
          handleDeclaration(declaration, true);
        }
        continue;
      }
      handleDeclaration(child, false);
    }
  }

  for (const child of root.namedChildren) {
    if (!child) {
      continue;
    }
    if (child.type === "import_statement") {
      readImportStatement(child);
      continue;
    }
    if (child.type === "export_statement") {
      readModuleSource(child);
      const declaration = readExportDeclaration(child);
      if (declaration) {
        handleDeclaration(declaration, true);
      }
      continue;
    }
    handleDeclaration(child, false);
  }

  return { symbols: collector.symbols, imports, references: [] };
}
