import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  cleanSignature,
  collectDescendants,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  findFirstDescendant,
  memberSignature,
  readName,
  startLineOf,
  unquoteSpecifier,
  type ExtractResult,
} from "./shared.js";

const TYPE_SPEC_TYPES = new Set(["type_spec", "type_alias"]);
const VALUE_SPEC_TYPES = new Set(["const_spec", "var_spec"]);
const IMPORT_SPEC_TYPES = new Set(["import_spec"]);
const STRING_LITERAL_TYPES = new Set(["interpreted_string_literal", "raw_string_literal"]);
const TYPE_IDENTIFIER_TYPES = new Set(["type_identifier"]);

export function extractGo(root: Node, source: string): ExtractResult {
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

  const handleImports = (node: Node): void => {
    for (const spec of collectDescendants(node, IMPORT_SPEC_TYPES, 2)) {
      const pathNode =
        spec.childForFieldName("path") ??
        findFirstDescendant(spec, STRING_LITERAL_TYPES, 2);
      if (pathNode) {
        addImport(unquoteSpecifier(pathNode.text));
      }
    }
  };

  const handleTypeDeclaration = (node: Node): void => {
    for (const spec of collectDescendants(node, TYPE_SPEC_TYPES, 2)) {
      const name = readName(spec);
      if (!name) {
        continue;
      }
      const typeNode = spec.childForFieldName("type");
      const kind =
        typeNode?.type === "struct_type"
          ? "class"
          : typeNode?.type === "interface_type"
            ? "interface"
            : "type";
      let signature: string;
      if (typeNode?.type === "struct_type") {
        signature = `type ${name} struct`;
      } else if (typeNode?.type === "interface_type") {
        signature = `type ${name} interface`;
      } else if (spec.type === "type_alias") {
        signature = cleanSignature(`type ${name} = ${typeNode?.text ?? ""}`);
      } else {
        signature = cleanSignature(`type ${name} ${typeNode?.text ?? ""}`);
      }
      const docStartLine = findLeadingDocStartLine(node);
      collector.add({
        name,
        kind,
        startLine: startLineOf(spec),
        endLine: endLineOf(spec),
        ...(docStartLine ? { docStartLine } : {}),
        signature,
        exported: /^[A-Z]/u.test(name),
      });
    }
  };

  const handleValueDeclaration = (node: Node): void => {
    const keyword = node.type === "const_declaration" ? "const" : "var";
    for (const spec of collectDescendants(node, VALUE_SPEC_TYPES, 2)) {
      const typeNode = spec.childForFieldName("type");
      const suffix = typeNode ? ` ${typeNode.text.trim()}` : "";
      let nameNodes = spec.childrenForFieldName("name").filter((child): child is Node => child !== null);
      if (nameNodes.length === 0) {
        nameNodes = spec.namedChildren.filter((child): child is Node => child?.type === "identifier");
      }
      for (const nameNode of nameNodes) {
        const name = nameNode.text.trim();
        if (!name) {
          continue;
        }
        collector.add({
          name,
          kind: "variable",
          startLine: startLineOf(spec),
          endLine: endLineOf(spec),
          signature: cleanSignature(`${keyword} ${name}${suffix}`),
          exported: /^[A-Z]/u.test(name),
        });
      }
    }
  };

  const handleMethod = (node: Node): void => {
    const name = readName(node);
    if (!name) {
      return;
    }
    const nameNode = node.childForFieldName("name");
    const receiver = node.childForFieldName("receiver");
    const receiverType = receiver
      ? findFirstDescendant(receiver, TYPE_IDENTIFIER_TYPES, 4)
      : null;
    const containerName = receiverType?.text
      .replace(/\[[\s\S]*$/u, "")
      .replace(/[*]/gu, "")
      .trim();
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
      exported: /^[A-Z]/u.test(name),
      ...(containerName ? { containerName } : {}),
    });
  };

  const handleFunction = (node: Node): void => {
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
      exported: /^[A-Z]/u.test(name),
    });
  };

  for (const child of root.namedChildren) {
    if (!child) {
      continue;
    }
    switch (child.type) {
      case "function_declaration":
        handleFunction(child);
        break;
      case "method_declaration":
        handleMethod(child);
        break;
      case "type_declaration":
        handleTypeDeclaration(child);
        break;
      case "const_declaration":
      case "var_declaration":
        handleValueDeclaration(child);
        break;
      case "import_declaration":
        handleImports(child);
        break;
      default:
        break;
    }
  }

  return { symbols: collector.symbols, imports, references: [] };
}
