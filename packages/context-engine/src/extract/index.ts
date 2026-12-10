import type { Node } from "web-tree-sitter";
import type { ContextLanguage } from "../contract.js";
import { extractGo } from "./go.js";
import { extractPython } from "./python.js";
import { extractAstReferences } from "./references.js";
import { extractRust } from "./rust.js";
import { extractTypescript } from "./typescript.js";
import type { ExtractResult } from "./shared.js";

export type { ExtractResult, ExtractedReferenceDraft, ExtractedSymbolDraft } from "./shared.js";

export function extractSymbols(
  language: ContextLanguage,
  root: Node,
  source: string,
): ExtractResult {
  const base = extractByLanguage(language, root, source);
  const { references, dynamicImports } = extractAstReferences(language, root, base.symbols);
  if (dynamicImports.length === 0) {
    return { ...base, references };
  }
  const mergedImports = [...base.imports];
  const seen = new Set(mergedImports);
  for (const spec of dynamicImports) {
    if (!seen.has(spec)) {
      seen.add(spec);
      mergedImports.push(spec);
    }
  }
  return {
    symbols: base.symbols,
    imports: mergedImports,
    references,
  };
}

function extractByLanguage(
  language: ContextLanguage,
  root: Node,
  source: string,
): Pick<ExtractResult, "symbols" | "imports"> {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
      return extractTypescript(root, source);
    case "python":
      return extractPython(root, source);
    case "go":
      return extractGo(root, source);
    case "rust":
      return extractRust(root, source);
  }
}
