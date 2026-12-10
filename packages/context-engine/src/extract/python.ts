import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  cleanSignature,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  memberSignature,
  readName,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

const DEFINITION_NODE_TYPES = new Set(["class_definition", "function_definition", "decorated_definition"]);

export function extractPython(root: Node, source: string): ExtractResult {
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

  const handleDefinition = (node: Node, outer: Node | null, container: string | null): void => {
    if (node.type === "decorated_definition") {
      const inner = node.childForFieldName("definition");
      if (inner) {
        handleDefinition(inner, outer ?? node, container);
      }
      return;
    }

    if (node.type === "class_definition") {
      const name = readName(node);
      if (!name) {
        return;
      }
      const docStartLine = findLeadingDocStartLine(outer ?? node);
      collector.add({
        name,
        kind: "class",
        startLine: startLineOf(outer ?? node),
        endLine: endLineOf(node),
        ...(docStartLine ? { docStartLine } : {}),
        signature: declarationSignature(source, node),
        exported: !name.startsWith("_"),
      });
      const body = node.childForFieldName("body");
      if (!body) {
        return;
      }
      for (const child of body.namedChildren) {
        if (child && DEFINITION_NODE_TYPES.has(child.type)) {
          handleDefinition(child, null, name);
        }
      }
      return;
    }

    if (node.type === "function_definition") {
      const name = readName(node);
      if (!name) {
        return;
      }
      const nameNode = node.childForFieldName("name");
      const docStartLine = findLeadingDocStartLine(outer ?? node);
      collector.add({
        name,
        kind: container ? "method" : "function",
        startLine: startLineOf(outer ?? node),
        endLine: endLineOf(node),
        ...(docStartLine ? { docStartLine } : {}),
        signature:
          container && nameNode
            ? memberSignature(source, node, nameNode)
            : declarationSignature(source, node),
        exported: !name.startsWith("_"),
        ...(container ? { containerName: container } : {}),
      });
    }
  };

  const handleAssignment = (assignment: Node): void => {
    const left = assignment.childForFieldName("left");
    if (!left || left.type !== "identifier") {
      return;
    }
    const name = left.text.trim();
    if (!name) {
      return;
    }
    const right = assignment.childForFieldName("right");
    collector.add({
      name,
      kind: "variable",
      startLine: startLineOf(assignment),
      endLine: endLineOf(assignment),
      signature: cleanSignature(right ? `${name} = ...` : name),
      exported: !name.startsWith("_"),
    });
  };

  const handleImportFrom = (node: Node): void => {
    const module = node.childForFieldName("module_name") ?? findRelativeImport(node);
    if (module) {
      addImport(module.text);
    }
  };

  const handleImportStatement = (node: Node): void => {
    if (node.type === "import_from_statement") {
      handleImportFrom(node);
      return;
    }
    for (const child of node.namedChildren) {
      if (!child) {
        continue;
      }
      if (child.type === "dotted_name") {
        addImport(child.text);
        continue;
      }
      if (child.type === "aliased_import") {
        const name = child.childForFieldName("name");
        if (name) {
          addImport(name.text);
        }
      }
    }
  };

  for (const child of root.namedChildren) {
    if (!child) {
      continue;
    }
    switch (child.type) {
      case "import_statement":
      case "import_from_statement":
        handleImportStatement(child);
        break;
      case "future_import_statement":
        break;
      case "class_definition":
      case "function_definition":
      case "decorated_definition":
        handleDefinition(child, null, null);
        break;
      case "expression_statement": {
        const expression = child.namedChildren[0];
        if (expression && expression.type === "assignment") {
          handleAssignment(expression);
        }
        break;
      }
      case "assignment":
        handleAssignment(child);
        break;
      default:
        break;
    }
  }

  return { symbols: collector.symbols, imports, references: [] };
}

function findRelativeImport(node: Node): Node | null {
  for (const child of node.namedChildren) {
    if (child?.type === "relative_import") {
      return child;
    }
  }
  return null;
}
