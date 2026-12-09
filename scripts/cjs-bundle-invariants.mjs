import { readFileSync } from "node:fs";
import ts from "typescript";

const IMPORT_META_OBJECT_NAME_RE = /^import_meta\d*$/;

/**
 * Scan compiled CJS bundle tokens (ignoring comments and string literals) for
 * unlowered `import.meta` accesses, esbuild's empty `var import_meta = {}`
 * fallback, and `createRequire(undefined / {} / void 0)` traps.
 */
export function findCjsBundleInvariantViolations({ code, filePath = "<cjs-bundle>" }) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, code);
  const violations = [];
  const window = [];

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    const text = scanner.getTokenText();
    window.push({ kind: token, text, pos: scanner.getTokenStart() });
    if (window.length > 6) {
      window.shift();
    }

    const len = window.length;

    // 1. Unlowered `import.meta` (tokens: import . meta)
    if (
      len >= 3 &&
      window[len - 3].kind === ts.SyntaxKind.ImportKeyword &&
      window[len - 2].kind === ts.SyntaxKind.DotToken &&
      window[len - 1].kind === ts.SyntaxKind.Identifier &&
      window[len - 1].text === "meta"
    ) {
      violations.push({
        file: filePath,
        rule: "unlowered-import-meta",
        pos: window[len - 3].pos,
        snippet: "import.meta",
      });
    }

    // 2. esbuild empty CJS lowering `var import_meta = {}`
    if (
      len >= 5 &&
      (window[len - 5].kind === ts.SyntaxKind.VarKeyword ||
        window[len - 5].kind === ts.SyntaxKind.ConstKeyword ||
        window[len - 5].kind === ts.SyntaxKind.LetKeyword) &&
      window[len - 4].kind === ts.SyntaxKind.Identifier &&
      IMPORT_META_OBJECT_NAME_RE.test(window[len - 4].text) &&
      window[len - 3].kind === ts.SyntaxKind.EqualsToken &&
      window[len - 2].kind === ts.SyntaxKind.OpenBraceToken &&
      window[len - 1].kind === ts.SyntaxKind.CloseBraceToken
    ) {
      violations.push({
        file: filePath,
        rule: "empty-import-meta-lowering",
        pos: window[len - 5].pos,
        snippet: `${window[len - 5].text} ${window[len - 4].text} = {}`,
      });
    }

    // 3. Direct broken createRequire invocations: createRequire(), createRequire(undefined), createRequire({}), createRequire(import_meta...)
    if (
      len >= 3 &&
      window[len - 3].kind === ts.SyntaxKind.Identifier &&
      window[len - 3].text === "createRequire" &&
      window[len - 2].kind === ts.SyntaxKind.OpenParenToken &&
      (window[len - 1].kind === ts.SyntaxKind.CloseParenToken ||
        window[len - 1].text === "undefined" ||
        IMPORT_META_OBJECT_NAME_RE.test(window[len - 1].text))
    ) {
      violations.push({
        file: filePath,
        rule: "broken-create-require",
        pos: window[len - 3].pos,
        snippet: `createRequire(${window[len - 1].kind === ts.SyntaxKind.CloseParenToken ? "" : window[len - 1].text})`,
      });
    }

    if (
      len >= 4 &&
      window[len - 4].kind === ts.SyntaxKind.Identifier &&
      window[len - 4].text === "createRequire" &&
      window[len - 3].kind === ts.SyntaxKind.OpenParenToken &&
      window[len - 2].kind === ts.SyntaxKind.VoidKeyword
    ) {
      violations.push({
        file: filePath,
        rule: "broken-create-require",
        pos: window[len - 4].pos,
        snippet: `createRequire(void ${text})`,
      });
    }

    if (
      len >= 4 &&
      window[len - 4].kind === ts.SyntaxKind.Identifier &&
      window[len - 4].text === "createRequire" &&
      window[len - 3].kind === ts.SyntaxKind.OpenParenToken &&
      window[len - 2].kind === ts.SyntaxKind.OpenBraceToken &&
      window[len - 1].kind === ts.SyntaxKind.CloseBraceToken
    ) {
      violations.push({
        file: filePath,
        rule: "broken-create-require",
        pos: window[len - 4].pos,
        snippet: "createRequire({})",
      });
    }

    // Handle re-scanning after `/` or regex ambiguity gracefully by default TS scanner rules.
    token = scanner.scan();
  }

  return violations;
}

export function assertCjsBundleInvariants(filePath) {
  const code = readFileSync(filePath, "utf8");
  const violations = findCjsBundleInvariantViolations({ code, filePath });
  if (violations.length > 0) {
    const details = violations
      .slice(0, 10)
      .map((item) => `${item.rule} at offset ${item.pos}: ${item.snippet}`)
      .join("\n- ");
    throw new Error(`CJS bundle invariant check failed for ${filePath}:\n- ${details}`);
  }
}
