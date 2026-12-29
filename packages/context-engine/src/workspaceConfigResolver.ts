import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MODULE_EXTENSIONS, TS_JS_REWRITES } from "./moduleResolution.js";
import { dirnamePosix, joinPosix, normalizePosix } from "./paths.js";

/**
 * 工作区 tsconfig.json (`baseUrl` / `paths`) 与 package.json (`name` / `imports` / `exports` / `main`)
 * 模块解析器：打通 `@/*`、`#src/*`、`@zcode/*`、`apps/zcode-cli/packages/*` 等真实 Monorepo 导入边。
 */

interface TsPathMapping {
  prefix: string;
  suffix: string;
  wildcard: boolean;
  targets: string[];
}

interface PackageAliasManifest {
  rootDir: string;
  name: string;
  main?: string;
  imports: Map<string, string[]>;
  exports: Map<string, string[]>;
}

interface TsConfigScope {
  configDir: string;
  baseUrl: string;
  mappings: TsPathMapping[];
}

export interface WorkspaceConfigResolver {
  // 修复原因（2026-12-29）：删除从未被实现使用的 resolvePathCandidates 形参，调用方不再传死回调。
  resolveSpecifier(
    fromFile: string,
    specifier: string,
    hasFile: (path: string) => boolean,
  ): string | null;
}

function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let quote = '"';
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/gu, "$1");
}

function parseJsonc(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(raw));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeExportTargets(value: unknown, pkgDir: string): string[] {
  const results: string[] = [];
  const visit = (entry: unknown): void => {
    if (typeof entry === "string") {
      const normalized = normalizePosix(joinPosix(pkgDir, entry));
      if (!normalized.startsWith("..")) results.push(normalized);
      return;
    }
    if (Array.isArray(entry)) {
      for (const item of entry) visit(item);
      return;
    }
    if (typeof entry === "object" && entry !== null) {
      const rec = entry as Record<string, unknown>;
      // 源码入口（types/default/import/node）优先于仅构建产物的 dist 映射，再退回常规重写。
      for (const key of ["types", "import", "node", "default", "require"]) {
        if (key in rec) visit(rec[key]);
      }
    }
  };
  visit(value);
  return results;
}

function parsePattern(pattern: string): { prefix: string; suffix: string; wildcard: boolean } {
  const starIndex = pattern.indexOf("*");
  if (starIndex < 0) {
    return { prefix: pattern, suffix: "", wildcard: false };
  }
  return {
    prefix: pattern.slice(0, starIndex),
    suffix: pattern.slice(starIndex + 1),
    wildcard: true,
  };
}

function matchPattern(specifier: string, pattern: string): string | null {
  const parsed = parsePattern(pattern);
  if (!parsed.wildcard) {
    return specifier === pattern ? "" : null;
  }
  if (!specifier.startsWith(parsed.prefix) || !specifier.endsWith(parsed.suffix)) {
    return null;
  }
  return specifier.slice(parsed.prefix.length, specifier.length - parsed.suffix.length);
}

function probeCandidate(candidate: string, hasFile: (path: string) => boolean): string | null {
  const normalized = normalizePosix(candidate);
  if (!normalized || normalized.startsWith("..")) return null;
  if (hasFile(normalized)) return normalized;

  // 若 package.json exports 指向 `./dist/foo.js`，回推映射至 `./src/foo.ts` / `.tsx` / `/index.ts`
  const candidates: string[] = [];
  if (normalized.includes("/dist/") || normalized.startsWith("dist/")) {
    candidates.push(normalized.replace(/(^|\/)dist\//u, "$1src/"));
  }
  candidates.push(normalized);

  for (const item of candidates) {
    if (hasFile(item)) return item;
    for (const [fromExt, rewrites] of Object.entries(TS_JS_REWRITES)) {
      if (item.endsWith(fromExt)) {
        const stem = item.slice(0, item.length - fromExt.length);
        for (const rewrite of rewrites) {
          if (hasFile(`${stem}${rewrite}`)) return `${stem}${rewrite}`;
        }
      }
    }
    for (const ext of MODULE_EXTENSIONS) {
      if (hasFile(`${item}${ext}`)) return `${item}${ext}`;
    }
    for (const ext of MODULE_EXTENSIONS) {
      const idx = joinPosix(item, `index${ext}`);
      if (hasFile(idx)) return idx;
    }
  }
  return null;
}

function collectConfigPaths(allRelativeFiles: readonly string[]) {
  const packageDirs: string[] = [];
  const tsConfigs: string[] = [];

  for (const rel of allRelativeFiles) {
    const file = normalizePosix(rel);
    if (file === "package.json" || file.endsWith("/package.json")) {
      if (!file.includes("node_modules/")) packageDirs.push(file);
    } else if (
      file === "tsconfig.json" ||
      file.endsWith("/tsconfig.json") ||
      /^([^/]+\/)*tsconfig\.[^/]+\.json$/u.test(file)
    ) {
      tsConfigs.push(file);
    }
  }

  // 直接探测可能被 TEXT_ONLY 或 scanner 过滤的根配置。
  for (const rootCfg of ["package.json", "tsconfig.json"]) {
    if (!packageDirs.includes(rootCfg) && rootCfg === "package.json") packageDirs.push(rootCfg);
    if (!tsConfigs.includes(rootCfg) && rootCfg === "tsconfig.json") tsConfigs.push(rootCfg);
  }
  return { packageDirs, tsConfigs };
}

async function loadPackageAliases(workspacePath: string, packageDirs: readonly string[]) {
  const packagesByName = new Map<string, PackageAliasManifest>();
  const packageByDir = new Map<string, PackageAliasManifest>();

  await Promise.all(
    packageDirs.slice(0, 160).map(async (pkgFile) => {
      try {
        const raw = await readFile(join(workspacePath, pkgFile), "utf8");
        const parsed = parseJsonc(raw);
        if (!parsed) return;
        const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
        const rootDir = dirnamePosix(pkgFile);
        const importsMap = new Map<string, string[]>();
        if (typeof parsed.imports === "object" && parsed.imports !== null && !Array.isArray(parsed.imports)) {
          for (const [k, v] of Object.entries(parsed.imports as Record<string, unknown>)) {
            const targets = normalizeExportTargets(v, rootDir === "." ? "" : rootDir);
            if (targets.length > 0) importsMap.set(k, targets);
          }
        }
        const exportsMap = new Map<string, string[]>();
        if (typeof parsed.exports === "string" || Array.isArray(parsed.exports)) {
          const targets = normalizeExportTargets(parsed.exports, rootDir === "." ? "" : rootDir);
          if (targets.length > 0) exportsMap.set(".", targets);
        } else if (typeof parsed.exports === "object" && parsed.exports !== null) {
          for (const [k, v] of Object.entries(parsed.exports as Record<string, unknown>)) {
            if (k.startsWith(".")) {
              const targets = normalizeExportTargets(v, rootDir === "." ? "" : rootDir);
              if (targets.length > 0) exportsMap.set(k, targets);
            } else {
              const targets = normalizeExportTargets(parsed.exports, rootDir === "." ? "" : rootDir);
              if (targets.length > 0) exportsMap.set(".", targets);
              break;
            }
          }
        }
        const manifest: PackageAliasManifest = {
          rootDir: rootDir === "." ? "" : rootDir,
          name,
          ...(typeof parsed.main === "string" ? { main: parsed.main } : {}),
          imports: importsMap,
          exports: exportsMap,
        };
        packageByDir.set(manifest.rootDir, manifest);
        if (name) packagesByName.set(name, manifest);
      } catch {
        // 忽略不存在或无效 JSON
      }
    }),
  );
  return { packagesByName, packageByDir };
}

async function loadTsConfigScopes(workspacePath: string, tsConfigs: readonly string[]) {
  const scopesByDir = new Map<string, TsConfigScope>();
  await Promise.all(
    tsConfigs.slice(0, 120).map(async (tsFile) => {
      try {
        const raw = await readFile(join(workspacePath, tsFile), "utf8");
        const parsed = parseJsonc(raw);
        if (!parsed) return;
        const compilerOptions = parsed.compilerOptions;
        if (typeof compilerOptions !== "object" || compilerOptions === null) return;
        const opts = compilerOptions as Record<string, unknown>;
        const pathsObj = opts.paths;
        if (typeof pathsObj !== "object" || pathsObj === null) return;
        const configDir = dirnamePosix(tsFile) === "." ? "" : dirnamePosix(tsFile);
        const baseUrlRaw = typeof opts.baseUrl === "string" ? opts.baseUrl : ".";
        const baseUrl = normalizePosix(joinPosix(configDir, baseUrlRaw));
        const mappings: TsPathMapping[] = [];
        for (const [pattern, rawTargets] of Object.entries(pathsObj as Record<string, unknown>)) {
          if (!Array.isArray(rawTargets)) continue;
          const targets = rawTargets.filter((t): t is string => typeof t === "string" && t.length > 0);
          if (targets.length === 0) continue;
          mappings.push({ ...parsePattern(pattern), targets });
        }
        if (mappings.length > 0 && !scopesByDir.has(configDir)) {
          scopesByDir.set(configDir, { configDir, baseUrl: baseUrl === "." ? "" : baseUrl, mappings });
        }
      } catch {
        // 忽略不存在或损坏的 tsconfig
      }
    }),
  );
  return scopesByDir;
}

function findNearestPackage(
  packageByDir: ReadonlyMap<string, PackageAliasManifest>,
  fromFile: string,
): PackageAliasManifest | null {
  let dir = dirnamePosix(fromFile);
  for (let depth = 0; depth < 12; depth += 1) {
    const normalized = dir === "." ? "" : dir;
    const pkg = packageByDir.get(normalized);
    if (pkg) return pkg;
    if (!normalized) break;
    dir = dirnamePosix(normalized);
  }
  return null;
}

function findNearestTsScopes(
  scopesByDir: ReadonlyMap<string, TsConfigScope>,
  fromFile: string,
): TsConfigScope[] {
  const result: TsConfigScope[] = [];
  let dir = dirnamePosix(fromFile);
  for (let depth = 0; depth < 12; depth += 1) {
    const normalized = dir === "." ? "" : dir;
    const scope = scopesByDir.get(normalized);
    if (scope) result.push(scope);
    if (!normalized) break;
    dir = dirnamePosix(normalized);
  }
  return result;
}

export async function buildWorkspaceConfigResolver(
  workspacePath: string,
  allRelativeFiles: readonly string[],
): Promise<WorkspaceConfigResolver> {
  const { packageDirs, tsConfigs } = collectConfigPaths(allRelativeFiles);
  const { packagesByName, packageByDir } = await loadPackageAliases(workspacePath, packageDirs);
  const scopesByDir = await loadTsConfigScopes(workspacePath, tsConfigs);

  return {
    resolveSpecifier(fromFile, specifier, hasFile) {
      // 1. Package `#*` subpath imports (e.g. `#src/foo.js`)
      if (specifier.startsWith("#")) {
        const pkg = findNearestPackage(packageByDir, fromFile);
        if (pkg) {
          for (const [pattern, targets] of pkg.imports) {
            const wildcardMatch = matchPattern(specifier, pattern);
            if (wildcardMatch === null) continue;
            for (const targetPattern of targets) {
              const candidate = targetPattern.includes("*")
                ? targetPattern.replace(/\*/gu, wildcardMatch)
                : targetPattern;
              const hit = probeCandidate(candidate, hasFile);
              if (hit) return hit;
            }
          }
        }
      }

      // 2. tsconfig paths (`@/*`, `#/*`, etc.)
      for (const scope of findNearestTsScopes(scopesByDir, fromFile)) {
        for (const mapping of scope.mappings) {
          const wildcardMatch = !mapping.wildcard
            ? specifier === mapping.prefix
              ? ""
              : null
            : specifier.startsWith(mapping.prefix) && specifier.endsWith(mapping.suffix)
              ? specifier.slice(mapping.prefix.length, specifier.length - mapping.suffix.length)
              : null;
          if (wildcardMatch === null) continue;
          for (const targetPattern of mapping.targets) {
            const replaced = targetPattern.includes("*")
              ? targetPattern.replace(/\*/gu, wildcardMatch)
              : targetPattern;
            const joined = normalizePosix(joinPosix(scope.baseUrl, replaced));
            const hit = probeCandidate(joined, hasFile);
            if (hit) return hit;
          }
        }
      }

      // 3. Monorepo package name + exports (`@zcode/core`, `@zcode/shared/node`, etc.)
      let matchedPkg: PackageAliasManifest | undefined;
      let subpath = ".";
      if (packagesByName.has(specifier)) {
        matchedPkg = packagesByName.get(specifier);
      } else {
        for (const [pkgName, pkg] of packagesByName) {
          if (specifier.startsWith(`${pkgName}/`)) {
            if (!matchedPkg || pkgName.length > matchedPkg.name.length) {
              matchedPkg = pkg;
              subpath = `./${specifier.slice(pkgName.length + 1)}`;
            }
          }
        }
      }
      if (matchedPkg) {
        // 先查 exports 精确与通配映射
        const directExports = matchedPkg.exports.get(subpath);
        if (directExports) {
          for (const target of directExports) {
            const hit = probeCandidate(target, hasFile);
            if (hit) return hit;
          }
        }
        for (const [pattern, targets] of matchedPkg.exports) {
          const wildcardMatch = matchPattern(subpath, pattern);
          if (wildcardMatch === null) continue;
          for (const targetPattern of targets) {
            const candidate = targetPattern.includes("*")
              ? targetPattern.replace(/\*/gu, wildcardMatch)
              : targetPattern;
            const hit = probeCandidate(candidate, hasFile);
            if (hit) return hit;
          }
        }
        // 退回包内 src/ 或 main
        const cleanSub = subpath === "." ? "" : subpath.slice(2);
        const fallbacks = cleanSub
          ? [
              joinPosix(matchedPkg.rootDir, "src", cleanSub),
              joinPosix(matchedPkg.rootDir, cleanSub),
            ]
          : [
              ...(matchedPkg.main ? [joinPosix(matchedPkg.rootDir, matchedPkg.main)] : []),
              joinPosix(matchedPkg.rootDir, "src/index"),
              joinPosix(matchedPkg.rootDir, "index"),
            ];
        for (const fb of fallbacks) {
          const hit = probeCandidate(fb, hasFile);
          if (hit) return hit;
        }
      }

      return null;
    },
  };
}
