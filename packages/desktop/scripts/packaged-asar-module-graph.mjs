import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import {
  DESKTOP_RUNTIME_ENTRY_FILES,
  REQUIRED_ASAR_RUNTIME_MODULES,
} from "./desktop-runtime-manifest.mjs";

const requireHere = createRequire(import.meta.url);
const asar = requireHere("@electron/asar");

const BUILTIN_SPECIFIERS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => name.replace(/^node:/, "")),
  "electron",
  "original-fs",
]);

function isBuiltinSpecifier(specifier) {
  if (specifier.startsWith("node:") || specifier === "electron" || specifier.startsWith("electron/")) {
    return true;
  }
  return BUILTIN_SPECIFIERS.has(specifier) || BUILTIN_SPECIFIERS.has(specifier.split("/")[0]);
}

function isJavaScriptModuleFile(filePath) {
  return /\.(?:js|cjs|mjs)$/i.test(filePath);
}

function normalizePosix(value) {
  return value.replaceAll("\\", "/");
}

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isInsideRoot(normalizedRoot, candidatePath) {
  const normalizedCandidate = normalizePosix(resolve(candidatePath));
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

function resolveFileCandidates(basePath, extensions = [".js", ".cjs", ".mjs", ".json", ".node"]) {
  if (isFile(basePath)) {
    return basePath;
  }
  for (const ext of extensions) {
    if (isFile(`${basePath}${ext}`)) {
      return `${basePath}${ext}`;
    }
  }
  for (const ext of [".js", ".cjs", ".mjs", ".json"]) {
    const indexPath = join(basePath, `index${ext}`);
    if (isFile(indexPath)) {
      return indexPath;
    }
  }
  return null;
}

function splitBareSpecifier(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    if (parts.length < 2) {
      throw new Error(`Invalid scoped module specifier: ${specifier}`);
    }
    const packageName = `${parts[0]}/${parts[1]}`;
    const rest = parts.slice(2).join("/");
    return { packageName, subpath: rest ? `./${rest}` : "." };
  }
  const slashIndex = specifier.indexOf("/");
  if (slashIndex === -1) {
    return { packageName: specifier, subpath: "." };
  }
  return {
    packageName: specifier.slice(0, slashIndex),
    subpath: `./${specifier.slice(slashIndex + 1)}`,
  };
}

function matchExportsSubpath(exportsMap, subpath) {
  if (Object.prototype.hasOwnProperty.call(exportsMap, subpath)) {
    return { entry: exportsMap[subpath], starReplacement: null };
  }
  let bestKey = null;
  let bestStar = null;
  for (const key of Object.keys(exportsMap)) {
    if (!key.startsWith("./") || !key.includes("*")) {
      continue;
    }
    const starIndex = key.indexOf("*");
    const prefix = key.slice(0, starIndex);
    const suffix = key.slice(starIndex + 1);
    if (
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      subpath.length >= prefix.length + suffix.length &&
      (bestKey === null || key.length > bestKey.length)
    ) {
      bestKey = key;
      bestStar = subpath.slice(prefix.length, subpath.length - suffix.length);
    }
  }
  if (bestKey !== null) {
    return { entry: exportsMap[bestKey], starReplacement: bestStar };
  }
  return null;
}

function selectConditionTarget(target, conditions, starReplacement = null) {
  if (target === null || target === undefined) {
    return null;
  }
  if (typeof target === "string") {
    return starReplacement !== null ? target.replaceAll("*", starReplacement) : target;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const resolved = selectConditionTarget(item, conditions, starReplacement);
      if (resolved) {
        return resolved;
      }
    }
    return null;
  }
  if (typeof target === "object") {
    for (const key of Object.keys(target)) {
      if (conditions.has(key)) {
        const resolved = selectConditionTarget(target[key], conditions, starReplacement);
        if (resolved) {
          return resolved;
        }
      }
    }
  }
  return null;
}

function resolvePackageExportsTarget(pkgJson, subpath, kind) {
  const exportsField = pkgJson.exports;
  if (exportsField === undefined || exportsField === null) {
    return null;
  }
  const conditions = new Set(
    kind === "esm" ? ["node", "import", "module", "default"] : ["node", "require", "default"],
  );

  if (typeof exportsField === "string" || Array.isArray(exportsField)) {
    if (subpath !== ".") {
      return null;
    }
    return selectConditionTarget(exportsField, conditions);
  }

  if (typeof exportsField === "object") {
    const keys = Object.keys(exportsField);
    const isSubpathMap = keys.some((key) => key.startsWith("."));
    if (isSubpathMap) {
      const match = matchExportsSubpath(exportsField, subpath);
      if (!match) {
        return null;
      }
      return selectConditionTarget(match.entry, conditions, match.starReplacement);
    }
    if (subpath !== ".") {
      return null;
    }
    return selectConditionTarget(exportsField, conditions);
  }

  return null;
}

function resolveInsideRoot(rootDir, callerFilePath, specifier, kind) {
  const normalizedRoot = normalizePosix(resolve(rootDir));

  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const rawTarget = resolve(dirname(callerFilePath), specifier);
    if (!isInsideRoot(normalizedRoot, rawTarget)) {
      throw new Error(`escaped archive root -> ${normalizePosix(rawTarget)}`);
    }
    if (kind === "esm") {
      if (isFile(rawTarget)) {
        return rawTarget;
      }
      throw new Error(`ERR_MODULE_NOT_FOUND (${specifier})`);
    }
    const resolved = resolveFileCandidates(rawTarget);
    if (!resolved) {
      throw new Error(`MODULE_NOT_FOUND (${specifier})`);
    }
    return resolved;
  }

  const { packageName, subpath } = splitBareSpecifier(specifier);
  let searchDir = dirname(resolve(callerFilePath));
  let matchedPkgDir = null;

  while (isInsideRoot(normalizedRoot, searchDir)) {
    const candidatePkgDir = join(searchDir, "node_modules", packageName);
    if (isFile(join(candidatePkgDir, "package.json"))) {
      matchedPkgDir = candidatePkgDir;
      break;
    }
    const parentDir = dirname(searchDir);
    if (parentDir === searchDir) {
      break;
    }
    searchDir = parentDir;
  }

  if (!matchedPkgDir) {
    throw new Error(`MISSING_PACKAGE (${packageName})`);
  }

  const pkgJson = JSON.parse(readFileSync(join(matchedPkgDir, "package.json"), "utf8"));
  if (pkgJson.exports !== undefined) {
    const relativeTarget = resolvePackageExportsTarget(pkgJson, subpath, kind);
    if (!relativeTarget) {
      throw new Error(`ERR_PACKAGE_PATH_NOT_EXPORTED (${specifier})`);
    }
    const resolved = resolve(matchedPkgDir, relativeTarget);
    if (!isInsideRoot(normalizedRoot, resolved)) {
      throw new Error(`escaped archive root -> ${normalizePosix(resolved)}`);
    }
    if (!isFile(resolved)) {
      throw new Error(`MISSING_EXPORT_TARGET (${specifier} -> ${relativeTarget})`);
    }
    return resolved;
  }

  if (subpath === ".") {
    const entryCandidate =
      typeof pkgJson.main === "string" && pkgJson.main.trim() ? pkgJson.main.trim() : "./index.js";
    const resolved = resolveFileCandidates(resolve(matchedPkgDir, entryCandidate));
    if (!resolved || !isInsideRoot(normalizedRoot, resolved)) {
      throw new Error(`MISSING_PACKAGE_MAIN (${specifier})`);
    }
    return resolved;
  }

  const resolved = resolveFileCandidates(resolve(matchedPkgDir, subpath));
  if (!resolved || !isInsideRoot(normalizedRoot, resolved)) {
    throw new Error(`MODULE_NOT_FOUND (${specifier})`);
  }
  return resolved;
}

function extractStaticModuleReferences(filePath, sourceText) {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const references = [];

  function visit(node, inTryBlock) {
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, true);
      if (node.catchClause) {
        visit(node.catchClause, inTryBlock);
      }
      if (node.finallyBlock) {
        visit(node.finallyBlock, inTryBlock);
      }
      return;
    }

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      references.push({ specifier: node.moduleSpecifier.text, kind: "esm", optional: inTryBlock });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      references.push({ specifier: node.moduleSpecifier.text, kind: "esm", optional: inTryBlock });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      references.push({ specifier: node.arguments[0].text, kind: "esm", optional: inTryBlock });
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      references.push({ specifier: node.arguments[0].text, kind: "cjs", optional: inTryBlock });
    }

    ts.forEachChild(node, (child) => visit(child, inTryBlock));
  }

  visit(sourceFile, false);
  return references;
}

function collectSeedQueue(rootDir, requiredModules = REQUIRED_ASAR_RUNTIME_MODULES) {
  const seeds = [];
  const rootPackageJsonPath = join(rootDir, "package.json");

  if (isFile(rootPackageJsonPath)) {
    const rootPackage = JSON.parse(readFileSync(rootPackageJsonPath, "utf8"));
    if (typeof rootPackage.main === "string" && rootPackage.main.trim()) {
      const mainPath = resolve(rootDir, rootPackage.main);
      if (isFile(mainPath)) {
        seeds.push(mainPath);
      } else {
        seeds.push({
          brokenFrom: "package.json#main",
          specifier: rootPackage.main,
          reason: "missing entry file",
        });
      }
    }
  }

  // 动态入口由 desktop-runtime-manifest 维护；缺少入口本身由 afterPack/preflight 报错，
  // 模块图只遍历本次归档中实际存在的入口并继续严格检查其可达依赖。
  for (const relativePath of DESKTOP_RUNTIME_ENTRY_FILES) {
    const fullPath = join(rootDir, relativePath);
    if (isFile(fullPath)) {
      seeds.push(fullPath);
    }
  }

  if (isFile(rootPackageJsonPath)) {
    for (const moduleName of requiredModules) {
      let resolvedAny = false;
      for (const kind of ["cjs", "esm"]) {
        try {
          seeds.push(resolveInsideRoot(rootDir, rootPackageJsonPath, moduleName, kind));
          resolvedAny = true;
        } catch {
          // A package may expose only CJS (`require`) or only ESM (`import`).
        }
      }
      if (!resolvedAny) {
        seeds.push({
          brokenFrom: "<required-runtime-module>",
          specifier: moduleName,
          reason: "missing module entrypoint",
        });
      }
    }
  }

  return seeds;
}

/**
 * Walk every reachable JS module starting from desktop process entrypoints and required runtime modules,
 * verifying that every unconditional static `import`/`export`/`require` resolves strictly inside the packaged root.
 */
export function findPackagedAsarModuleGraphViolations({
  extractedAsarDir,
  targetPlatformKey,
  requiredModules = REQUIRED_ASAR_RUNTIME_MODULES,
}) {
  const violations = [];
  const visited = new Set();
  const normalizedRoot = normalizePosix(resolve(extractedAsarDir));
  const queue = collectSeedQueue(extractedAsarDir, requiredModules);

  while (queue.length > 0) {
    const item = queue.shift();
    if (typeof item !== "string") {
      violations.push(`${item.brokenFrom} -> "${item.specifier}" (${item.reason})`);
      continue;
    }

    const normalizedFile = normalizePosix(resolve(item));
    if (visited.has(normalizedFile)) {
      continue;
    }
    visited.add(normalizedFile);

    if (!isJavaScriptModuleFile(normalizedFile) || !isFile(normalizedFile)) {
      continue;
    }

    const callerRelative = normalizedFile.startsWith(`${normalizedRoot}/`)
      ? normalizedFile.slice(normalizedRoot.length + 1)
      : normalizedFile;
    const references = extractStaticModuleReferences(
      normalizedFile,
      readFileSync(normalizedFile, "utf8"),
    );

    for (const reference of references) {
      // @lydell 的 Linux 子集只有 Unix 实现，入口仍保留 process.platform === 'win32'
      // 分支。只排除该目标下不可达的这一条边，其余引用（包括 unixTerminal）仍严格校验。
      if (targetPlatformKey?.startsWith("linux-") && callerRelative === "node_modules/node-pty/lib/index.js" &&
          reference.kind === "cjs" && reference.specifier === "./windowsTerminal") continue;
      if (isBuiltinSpecifier(reference.specifier)) {
        continue;
      }

      try {
        const targetPath = resolveInsideRoot(
          extractedAsarDir,
          normalizedFile,
          reference.specifier,
          reference.kind,
        );
        if (isJavaScriptModuleFile(targetPath)) {
          const normalizedTarget = normalizePosix(resolve(targetPath));
          if (!visited.has(normalizedTarget)) {
            queue.push(targetPath);
          }
        }
      } catch (error) {
        if (reference.optional) {
          continue;
        }
        const message =
          error instanceof Error ? error.code || error.message.split("\n")[0] : String(error);
        violations.push(`${callerRelative} -> "${reference.specifier}" (${message})`);
      }
    }
  }

  return {
    visitedFilesCount: visited.size,
    violations,
  };
}

/**
 * Extract `app.asar` to a temporary directory and verify all reachable runtime imports/requires resolve cleanly.
 */
export function verifyPackagedAsarModuleGraph({
  appAsarPath,
  targetPlatformKey,
  requiredModules = REQUIRED_ASAR_RUNTIME_MODULES,
}) {
  if (!existsSync(appAsarPath)) {
    throw new Error(`[asar-module-graph] missing app.asar: ${appAsarPath}`);
  }

  const extractDir = mkdtempSync(join(tmpdir(), "zcode-asar-graph-"));
  try {
    asar.extractAll(appAsarPath, extractDir);
    const { visitedFilesCount, violations } = findPackagedAsarModuleGraphViolations({
      extractedAsarDir: extractDir,
      targetPlatformKey,
      requiredModules,
    });
    if (violations.length > 0) {
      throw new Error(
        `[asar-module-graph] reachable runtime module resolution failed (${violations.length} errors across ${visitedFilesCount} files):\n- ${violations.join("\n- ")}`,
      );
    }
    return { visitedFilesCount };
  } finally {
    rmSync(extractDir, { force: true, recursive: true });
  }
}
