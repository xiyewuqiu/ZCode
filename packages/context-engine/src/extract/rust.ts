import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  memberSignature,
  readName,
  signatureSlice,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

const STRUCT_LIKE_TYPES = new Set([
  "struct_item",
  "enum_item",
  "trait_item",
  "type_item",
  "union_item",
]);

export function extractRust(root: Node, source: string): ExtractResult {
  const collector = new SymbolCollector();
  const imports: string[] = [];
  const seenImports = new Set<string>();

  const addImport = (value: string): void => {
    const specifier = normalizeUseSpecifier(value);
    if (!specifier || seenImports.has(specifier) || imports.length >= MAX_IMPORTS_PER_FILE) {
      return;
    }
    seenImports.add(specifier);
    imports.push(specifier);
  };

  function handleFunction(node: Node, container: string | null): void {
    const name = readName(node);
    if (!name) {
      return;
    }
    const nameNode = node.childForFieldName("name");
    const isMember = container !== null;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: isMember ? "method" : "function",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature:
        isMember && nameNode
          ? memberSignature(source, node, nameNode)
          : declarationSignature(source, node),
      exported: hasVisibilityModifier(node),
      ...(container ? { containerName: container } : {}),
    });
  }

  function handleImpl(node: Node, inheritedContainer: string | null): void {
    const typeNode = node.childForFieldName("type");
    const container = cleanRustTypeName(typeNode?.text) ?? inheritedContainer;
    const body = node.childForFieldName("body");
    if (!body) {
      return;
    }
    for (const child of body.namedChildren) {
      if (!child) {
        continue;
      }
      if (child.type === "function_item") {
        handleFunction(child, container);
      } else if (child.type === "const_item") {
        handleValue(child, container);
      }
    }
  }

  function handleTrait(node: Node): void {
    const name = readName(node);
    if (name) {
      collector.add({
        name,
        kind: "interface",
        startLine: startLineOf(node),
        endLine: endLineOf(node),
        signature: declarationSignature(source, node),
        exported: hasVisibilityModifier(node),
      });
    }
    const body = node.childForFieldName("body");
    if (!body) {
      return;
    }
    for (const child of body.namedChildren) {
      if (child?.type === "function_item") {
        handleFunction(child, name);
      }
    }
  }

  function handleValue(node: Node, container: string | null): void {
    const name = readName(node);
    if (!name) {
      return;
    }
    const valueNode = node.childForFieldName("value");
    collector.add({
      name,
      kind: "variable",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      signature: signatureSlice(
        source,
        node.startIndex,
        valueNode ? valueNode.startIndex : node.endIndex,
      ),
      exported: hasVisibilityModifier(node),
      ...(container ? { containerName: container } : {}),
    });
  }

  function handleMod(node: Node): void {
    const body = node.childForFieldName("body");
    if (body) {
      for (const child of body.namedChildren) {
        if (child) {
          visit(child, null);
        }
      }
      return;
    }
    const name = readName(node);
    if (name) {
      // `mod foo;` 指向同目录（或同名模块目录）下的文件；用专用前缀交给仓库图解析。
      addImport(`mod::${name}`);
    }
  }

  function visit(node: Node, container: string | null): void {
    switch (node.type) {
      case "function_item":
        handleFunction(node, container);
        return;
      case "struct_item":
      case "enum_item":
      case "union_item":
      case "type_item": {
        if (!STRUCT_LIKE_TYPES.has(node.type)) {
          return;
        }
        const name = readName(node);
        if (!name) {
          return;
        }
        collector.add({
          name,
          kind: node.type === "struct_item" ? "class" : node.type === "enum_item" ? "enum" : "type",
          startLine: startLineOf(node),
          endLine: endLineOf(node),
          signature: declarationSignature(source, node),
          exported: hasVisibilityModifier(node),
        });
        return;
      }
      case "trait_item":
        handleTrait(node);
        return;
      case "impl_item":
        handleImpl(node, container);
        return;
      case "mod_item":
        handleMod(node);
        return;
      case "const_item":
      case "static_item":
        handleValue(node, container);
        return;
      case "use_declaration": {
        const argument = node.childForFieldName("argument");
        if (argument) {
          addImport(argument.text);
        }
        return;
      }
      case "extern_crate_declaration": {
        const name = readName(node);
        if (name) {
          addImport(name);
        }
        return;
      }
      default:
        return;
    }
  }

  for (const child of root.namedChildren) {
    if (child) {
      visit(child, null);
    }
  }

  return { symbols: collector.symbols, imports, references: [] };
}

function hasVisibilityModifier(node: Node): boolean {
  return node.namedChildren.some((child) => child?.type === "visibility_modifier");
}

function cleanRustTypeName(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const cleaned = value
    .replace(/<[\s\S]*$/u, "")
    .replace(/^&(?:mut\s+)?/u, "")
    .replace(/^dyn\s+/u, "")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeUseSpecifier(value: string): string | null {
  let specifier = value
    .trim()
    .replace(/;$/u, "")
    .replace(/\s+as\s+[\s\S]*$/iu, "")
    .trim();
  const braceIndex = specifier.indexOf("::{");
  if (braceIndex >= 0) {
    specifier = specifier.slice(0, braceIndex);
  }
  specifier = specifier.replace(/::\*$/u, "").replace(/::$/u, "").replace(/^::/u, "");
  return specifier.length > 0 ? specifier : null;
}
