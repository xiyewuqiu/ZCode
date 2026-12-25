import type { Node } from "web-tree-sitter";
import { extractorForLanguage, type ContextLanguage } from "../languages.js";
import { extractBash } from "./bash.js";
import { extractCpp } from "./cpp.js";
import { extractCsharp } from "./csharp.js";
import { extractDart } from "./dart.js";
import { extractGo } from "./go.js";
import { extractJava } from "./java.js";
import { extractKotlin } from "./kotlin.js";
import { extractLua } from "./lua.js";
import { extractPhp } from "./php.js";
import { extractPython } from "./python.js";
import { extractAstReferences } from "./references.js";
import { extractRuby } from "./ruby.js";
import { extractRust } from "./rust.js";
import { extractScala } from "./scala.js";
import { extractSwift } from "./swift.js";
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

/**
 * 提取器分派：语言 → 提取器键由 `languages.ts` 的注册表提供，
 * 这里的 switch 只覆盖提取器实现本身（新增语言不再需要改四处）。
 */
function extractByLanguage(
  language: ContextLanguage,
  root: Node,
  source: string,
): Pick<ExtractResult, "symbols" | "imports"> {
  switch (extractorForLanguage(language)) {
    case "typescript":
      return extractTypescript(root, source);
    case "python":
      return extractPython(root, source);
    case "go":
      return extractGo(root, source);
    case "rust":
      return extractRust(root, source);
    case "java":
      return extractJava(root, source);
    case "csharp":
      return extractCsharp(root, source);
    case "cpp":
      return extractCpp(root, source);
    case "dart":
      return extractDart(root, source);
    case "kotlin":
      return extractKotlin(root, source);
    case "swift":
      return extractSwift(root, source);
    case "php":
      return extractPhp(root, source);
    case "ruby":
      return extractRuby(root, source);
    case "bash":
      return extractBash(root, source);
    case "scala":
      return extractScala(root, source);
    case "lua":
      return extractLua(root, source);
  }
}
