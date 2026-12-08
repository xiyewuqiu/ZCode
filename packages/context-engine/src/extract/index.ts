import type { Node } from "web-tree-sitter";
import type { ContextLanguage } from "../contract.js";
import { extractGo } from "./go.js";
import { extractPython } from "./python.js";
import { extractRust } from "./rust.js";
import { extractTypescript } from "./typescript.js";
import type { ExtractResult } from "./shared.js";

export type { ExtractResult, ExtractedSymbolDraft } from "./shared.js";

export function extractSymbols(
  language: ContextLanguage,
  root: Node,
  source: string,
): ExtractResult {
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
