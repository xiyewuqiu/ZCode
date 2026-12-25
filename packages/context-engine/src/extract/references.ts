import type { Node } from "web-tree-sitter";
import type { ContextEdgeKind } from "../contract.js";
import type { ContextLanguage } from "../languages.js";
import type { ExtractedReferenceDraft, ExtractedSymbolDraft } from "./shared.js";

const MAX_VISITED_AST_NODES = 25_000;
const MAX_REFERENCES_PER_FILE = 800;

const TRIVIAL_CALL_TARGETS = new Set([
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "push",
  "pop",
  "shift",
  "unshift",
  "map",
  "filter",
  "reduce",
  "forEach",
  "some",
  "every",
  "find",
  "includes",
  "slice",
  "splice",
  "split",
  "join",
  "trim",
  "replace",
  "replaceAll",
  "startsWith",
  "endsWith",
  "toLowerCase",
  "toUpperCase",
  "get",
  "set",
  "has",
  "delete",
  "clear",
  "add",
  "keys",
  "values",
  "entries",
  "from",
  "resolve",
  "reject",
  "then",
  "catch",
  "finally",
  "stringify",
  "parse",
  "len",
  "print",
  "append",
  "clone",
  "unwrap",
  "expect",
]);

const TRIVIAL_TYPE_TARGETS = new Set([
  "Record",
  "Partial",
  "Required",
  "Readonly",
  "Pick",
  "Omit",
  "Exclude",
  "Extract",
  "NonNullable",
  "ReturnType",
  "Parameters",
  "Promise",
  "Array",
  "ReadonlyArray",
  "Map",
  "ReadonlyMap",
  "Set",
  "ReadonlySet",
  "Error",
  "Date",
  "Buffer",
  "Uint8Array",
  "Float32Array",
  "Int8Array",
  "unknown",
  "never",
  "void",
  "String",
  "Vec",
  "Option",
  "Result",
  "Box",
  "Arc",
]);

export interface ReferenceExtractionOutput {
  references: ExtractedReferenceDraft[];
  dynamicImports: string[];
}

function unquote(value: string): string {
  return value.trim().replace(/^["'`]|["'`]$/gu, "");
}

function enclosingSymbolForLine(
  line: number,
  sortedSymbols: readonly ExtractedSymbolDraft[],
): string | undefined {
  let best: ExtractedSymbolDraft | undefined;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (const sym of sortedSymbols) {
    if (sym.startLine > line) break;
    if (sym.endLine >= line) {
      const span = sym.endLine - sym.startLine;
      // 最内层声明（例如 class 中的 method）行跨度最小，优先归属为调用方。
      if (span <= bestSpan) {
        best = sym;
        bestSpan = span;
      }
    }
  }
  if (!best) return undefined;
  return best.containerName ? `${best.containerName}.${best.name}` : best.name;
}

function extractCalleeName(node: Node): string | null {
  switch (node.type) {
    case "identifier":
    case "type_identifier":
    case "property_identifier":
    case "field_identifier":
      return node.text.trim() || null;
    case "member_expression":
    case "selector_expression":
    case "field_expression": {
      const prop =
        node.childForFieldName("property") ??
        node.childForFieldName("field") ??
        node.namedChildren[node.namedChildren.length - 1] ??
        null;
      return prop ? prop.text.trim() || null : null;
    }
    case "attribute": {
      const attr = node.childForFieldName("attribute");
      return attr ? attr.text.trim() || null : null;
    }
    case "scoped_identifier": {
      const nameNode = node.childForFieldName("name");
      return nameNode ? nameNode.text.trim() || null : node.text.trim() || null;
    }
    default:
      return null;
  }
}

/**
 * 在单一 AST 遍历中提取函数/方法调用、JSX 组件渲染、类型引用以及动态 import/require 边。
 */
export function extractAstReferences(
  language: ContextLanguage,
  root: Node,
  symbols: readonly ExtractedSymbolDraft[],
): ReferenceExtractionOutput {
  const sortedSymbols = [...symbols]
    .filter((s) => s.kind !== "import" && s.kind !== "export")
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);

  const references: ExtractedReferenceDraft[] = [];
  const dynamicImports: string[] = [];
  const seenRefs = new Set<string>();
  const seenDynamic = new Set<string>();

  const pushRef = (name: string | null, kind: ContextEdgeKind, line: number): void => {
    if (!name || references.length >= MAX_REFERENCES_PER_FILE) return;
    const cleaned = name.trim();
    if (cleaned.length < 2 || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(cleaned)) return;
    if (kind === "call" && TRIVIAL_CALL_TARGETS.has(cleaned)) return;
    if (kind === "type_ref" && TRIVIAL_TYPE_TARGETS.has(cleaned)) return;

    const callerSymbol = enclosingSymbolForLine(line, sortedSymbols);
    const dedupeKey = `${kind}:${cleaned}:${line}`;
    if (seenRefs.has(dedupeKey)) return;
    seenRefs.add(dedupeKey);
    references.push({
      targetSymbol: cleaned,
      kind,
      line,
      ...(callerSymbol ? { sourceSymbol: callerSymbol } : {}),
    });
  };

  const pushDynamicImport = (raw: string): void => {
    const spec = unquote(raw);
    if (!spec || seenDynamic.has(spec)) return;
    seenDynamic.add(spec);
    dynamicImports.push(spec);
  };

  const stack: Node[] = [root];
  let visited = 0;

  while (stack.length > 0 && visited < MAX_VISITED_AST_NODES) {
    const node = stack.pop();
    if (!node) continue;
    visited += 1;

    const line = node.startPosition.row + 1;

    if (
      (language === "typescript" || language === "tsx" || language === "javascript") &&
      node.type === "call_expression"
    ) {
      const fnNode = node.childForFieldName("function");
      if (fnNode?.type === "import") {
        const args = node.childForFieldName("arguments");
        const firstArg = args?.namedChildren[0];
        if (firstArg && (firstArg.type === "string" || firstArg.type === "template_string")) {
          pushDynamicImport(firstArg.text);
        }
      } else if (fnNode?.type === "identifier" && fnNode.text === "require") {
        const args = node.childForFieldName("arguments");
        const firstArg = args?.namedChildren[0];
        if (firstArg?.type === "string") {
          pushDynamicImport(firstArg.text);
        }
      } else if (fnNode) {
        pushRef(extractCalleeName(fnNode), "call", line);
      }
    } else if (node.type === "new_expression") {
      const ctor = node.childForFieldName("constructor");
      if (ctor) pushRef(extractCalleeName(ctor), "call", line);
    } else if (node.type === "jsx_opening_element" || node.type === "jsx_self_closing_element") {
      const nameNode = node.childForFieldName("name");
      const rawTag = nameNode ? extractCalleeName(nameNode) : null;
      if (rawTag && /^[A-Z]/u.test(rawTag)) {
        pushRef(rawTag, "jsx", line);
      }
    } else if (node.type === "call" && language === "python") {
      const fnNode = node.childForFieldName("function");
      if (fnNode) pushRef(extractCalleeName(fnNode), "call", line);
    } else if (node.type === "call_expression" && (language === "go" || language === "rust")) {
      const fnNode = node.childForFieldName("function");
      if (fnNode) pushRef(extractCalleeName(fnNode), "call", line);
    } else if (node.type === "macro_invocation" && language === "rust") {
      const macroNode = node.childForFieldName("macro");
      if (macroNode) pushRef(extractCalleeName(macroNode), "call", line);
    } else if (node.type === "type_identifier") {
      const parentType = node.parent?.type;
      // 跳过类型声明自身的定义标识符，只保留“引用点”。
      if (
        parentType !== "interface_declaration" &&
        parentType !== "type_alias_declaration" &&
        parentType !== "class_declaration" &&
        parentType !== "type_spec" &&
        parentType !== "struct_item" &&
        parentType !== "enum_item" &&
        parentType !== "trait_item" &&
        // C/C++ 的类型定义节点：跳过声明本身，避免每个 struct/class 都产生自引用边。
        parentType !== "struct_specifier" &&
        parentType !== "class_specifier" &&
        parentType !== "union_specifier" &&
        parentType !== "enum_specifier" &&
        parentType !== "type_definition"
      ) {
        pushRef(node.text, "type_ref", line);
      }
    }

    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }

  return { references, dynamicImports };
}
