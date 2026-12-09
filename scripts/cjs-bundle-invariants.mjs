import { readFileSync } from "node:fs";
import ts from "typescript";

const IMPORT_META_OBJECT_NAME_RE = /^import_meta\d*$/;

/**
 * Walk a compiled CJS AST (using TypeScript's full JS parser so regex literals
 * and template strings never desynchronize string boundaries) to catch:
 * - unlowered `import.meta` accesses
 * - esbuild's empty `var import_meta = {}` fallback
 * - `createRequire(...)` called with `undefined`, `void 0`, `{}`, `()`, or `import_meta*`
 */
export function findCjsBundleInvariantViolations({ code, filePath = "<cjs-bundle>" }) {
  const sourceFile = ts.createSourceFile(
    filePath,
    code,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const violations = [];

  function tokenOffset(node) {
    return ts.skipTrivia(code, node.pos);
  }

  function visit(node) {
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      violations.push({
        file: filePath,
        rule: "unlowered-import-meta",
        pos: tokenOffset(node),
        snippet: "import.meta",
      });
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      IMPORT_META_OBJECT_NAME_RE.test(node.name.text) &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer) &&
      node.initializer.properties.length === 0
    ) {
      violations.push({
        file: filePath,
        rule: "empty-import-meta-lowering",
        pos: tokenOffset(node),
        snippet: `${node.name.text} = {}`,
      });
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "createRequire"
    ) {
      const arg = node.arguments[0];
      const brokenArg =
        !arg ||
        (ts.isIdentifier(arg) && arg.text === "undefined") ||
        ts.isVoidExpression(arg) ||
        (ts.isObjectLiteralExpression(arg) && arg.properties.length === 0) ||
        (ts.isPropertyAccessExpression(arg) &&
          ts.isIdentifier(arg.expression) &&
          IMPORT_META_OBJECT_NAME_RE.test(arg.expression.text));
      if (brokenArg) {
        const start = tokenOffset(node);
        violations.push({
          file: filePath,
          rule: "broken-create-require",
          pos: start,
          snippet: code.slice(start, Math.min(code.length, node.end)).slice(0, 80),
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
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
