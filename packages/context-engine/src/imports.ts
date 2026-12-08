import type { IndexedFile } from "./indexData.js";
import {
  basenamePosix,
  dirnamePosix,
  extensionPosix,
  joinPosix,
  normalizePosix,
} from "./paths.js";
import { normalizeIdentifier } from "./tokenizer.js";

/**
 * 模块说明符解析与文件级 import 图。
 *
 * 索引构建时一次性解析 import 边，查询/RepoMap 复用同一份结果，
 * 避免每次查询重复解析说明符，也让 1-hop 扩展只需查表。
 */

const MODULE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".go",
  ".rs",
] as const;

/** NodeNext 风格：源码里 `./foo.js` 实际指向 `foo.ts`。 */
const TS_JS_REWRITES: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** import 边总量上限；防止超大 monorepo 的 barrel import 把内存撑爆。 */
const MAX_IMPORT_EDGES = 200_000;

export interface ImportGraph {
  /** 文件 -> 它直接 import 的 workspace 文件。 */
  targetsByFile: ReadonlyMap<string, readonly string[]>;
  /** 文件 -> 直接 import 它的 workspace 文件（反向边）。 */
  importersByFile: ReadonlyMap<string, readonly string[]>;
}

function buildDirectoryIndex(files: readonly IndexedFile[]): Map<string, string[]> {
  const dirIndex = new Map<string, string[]>();
  for (const file of files) {
    const directory = dirnamePosix(file.path);
    const bucket = dirIndex.get(directory);
    if (bucket) {
      bucket.push(file.path);
    } else {
      dirIndex.set(directory, [file.path]);
    }
  }
  for (const bucket of dirIndex.values()) {
    bucket.sort();
  }
  return dirIndex;
}

export function buildImportGraph(
  files: readonly IndexedFile[],
  byPath: ReadonlyMap<string, IndexedFile>,
  goModulePath: string | null,
): ImportGraph {
  const dirIndex = buildDirectoryIndex(files);
  const targetsByFile = new Map<string, string[]>();
  const importersByFile = new Map<string, string[]>();
  let edgeCount = 0;

  outer: for (const file of files) {
    const targets = new Set<string>();
    for (const specifier of file.imports) {
      if (edgeCount >= MAX_IMPORT_EDGES) {
        break outer;
      }
      const resolved = resolveImportSpecifier(
        file.path,
        specifier,
        byPath,
        dirIndex,
        goModulePath,
      );
      if (!resolved || resolved === file.path || targets.has(resolved)) {
        continue;
      }
      targets.add(resolved);
      edgeCount += 1;
      appendToBucket(importersByFile, resolved, file.path);
    }
    if (targets.size > 0) {
      targetsByFile.set(file.path, [...targets]);
    }
  }

  return { targetsByFile, importersByFile };
}

function appendToBucket(bucketMap: Map<string, string[]>, key: string, value: string): void {
  const bucket = bucketMap.get(key);
  if (bucket) {
    bucket.push(value);
  } else {
    bucketMap.set(key, [value]);
  }
}

function resolveImportSpecifier(
  fromFile: string,
  rawSpecifier: string,
  files: ReadonlyMap<string, IndexedFile>,
  dirIndex: ReadonlyMap<string, readonly string[]>,
  goModulePath: string | null,
): string | null {
  let specifier = rawSpecifier.trim();
  if (!specifier) {
    return null;
  }
  const queryStart = specifier.search(/[?#]/u);
  if (queryStart >= 0) {
    specifier = specifier.slice(0, queryStart);
  }
  if (!specifier) {
    return null;
  }

  if (specifier.startsWith(".")) {
    if (fromFile.endsWith(".py")) {
      return resolvePythonImport(fromFile, specifier, files);
    }
    return resolvePathLike(fromFile, specifier, files);
  }

  if (fromFile.endsWith(".rs")) {
    const rust = resolveRustImport(fromFile, specifier, files);
    if (rust) {
      return rust;
    }
  }

  if (fromFile.endsWith(".go") && goModulePath) {
    if (specifier === goModulePath || specifier.startsWith(`${goModulePath}/`)) {
      const rest = specifier.slice(goModulePath.length).replace(/^\/+/u, "");
      const directory = rest ? normalizePosix(rest) : ".";
      const inDirectory = dirIndex.get(directory);
      return inDirectory && inDirectory.length > 0 ? (inDirectory[0] ?? null) : null;
    }
  }

  if (fromFile.endsWith(".py")) {
    const pythonAbsolute = resolvePythonAbsolute(specifier, files);
    if (pythonAbsolute) {
      return pythonAbsolute;
    }
  }

  // 包内 `#src/*` 风格别名：以最近的 `src` 根为基准解析。
  if (specifier.startsWith("#")) {
    const sourceRoot = workspaceSourceRoot(fromFile);
    if (sourceRoot) {
      const subPath = specifier.replace(/^#/u, "").replace(/^src\//u, "");
      const resolved = resolvePathLike("", `${sourceRoot}/${subPath}`, files);
      if (resolved) {
        return resolved;
      }
    }
    return null;
  }

  const rootRelative = resolvePathLike("", specifier, files);
  if (rootRelative) {
    return rootRelative;
  }

  return resolvePackageSpecifier(specifier, files, dirIndex);
}

function resolvePathLike(
  fromFile: string,
  specifier: string,
  files: ReadonlyMap<string, IndexedFile>,
): string | null {
  const base = specifier.startsWith("/")
    ? normalizePosix(specifier.slice(1))
    : normalizePosix(joinPosix(dirnamePosix(fromFile), specifier));
  if (!base || base.startsWith("..")) {
    return null;
  }
  if (files.has(base)) {
    return base;
  }

  const extension = extensionPosix(base);
  const rewrites = extension ? TS_JS_REWRITES[extension] : undefined;
  if (rewrites) {
    const stem = base.slice(0, base.length - extension.length);
    for (const replacement of rewrites) {
      const candidate = `${stem}${replacement}`;
      if (files.has(candidate)) {
        return candidate;
      }
    }
  }

  for (const candidateExtension of MODULE_EXTENSIONS) {
    const candidate = `${base}${candidateExtension}`;
    if (files.has(candidate)) {
      return candidate;
    }
  }
  for (const candidateExtension of MODULE_EXTENSIONS) {
    const candidate = `${base}/index${candidateExtension}`;
    if (files.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolvePythonImport(
  fromFile: string,
  specifier: string,
  files: ReadonlyMap<string, IndexedFile>,
): string | null {
  const match = /^(\.+)([\s\S]*)$/u.exec(specifier);
  if (!match) {
    return null;
  }
  const dots = match[1]?.length ?? 0;
  const rest = (match[2] ?? "").replace(/^\./u, "").replace(/\./gu, "/");
  let base = dirnamePosix(fromFile);
  for (let level = 1; level < dots; level += 1) {
    base = dirnamePosix(base);
  }
  if (!rest) {
    const initFile = joinPosix(base, "__init__.py");
    return files.has(initFile) ? initFile : null;
  }
  const modulePath = normalizePosix(joinPosix(base, rest));
  return firstExisting(
    files,
    [`${modulePath}.py`, `${modulePath}.pyi`, joinPosix(modulePath, "__init__.py")],
  );
}

function resolvePythonAbsolute(
  specifier: string,
  files: ReadonlyMap<string, IndexedFile>,
): string | null {
  const modulePath = normalizePosix(specifier.replace(/\./gu, "/"));
  if (!modulePath) {
    return null;
  }
  return firstExisting(
    files,
    [`${modulePath}.py`, `${modulePath}.pyi`, joinPosix(modulePath, "__init__.py")],
  );
}

function resolveRustImport(
  fromFile: string,
  specifier: string,
  files: ReadonlyMap<string, IndexedFile>,
): string | null {
  const moduleDeclaration = specifier.startsWith("mod::") ? specifier.slice("mod::".length) : null;
  const segments = moduleDeclaration
    ? []
    : specifier.replace(/^::/u, "").split("::").filter(Boolean);
  if (!moduleDeclaration && segments.length === 0) {
    return null;
  }

  const findModule = (root: string, parts: readonly string[]): string | null => {
    for (let length = parts.length; length > 0; length -= 1) {
      const candidateBase = normalizePosix(joinPosix(root, parts.slice(0, length).join("/")));
      if (!candidateBase || candidateBase.startsWith("..")) {
        continue;
      }
      const found = firstExisting(files, [
        `${candidateBase}.rs`,
        joinPosix(candidateBase, "mod.rs"),
      ]);
      if (found) {
        return found;
      }
    }
    return null;
  };

  if (moduleDeclaration) {
    return findModule(rustModuleDir(fromFile), [moduleDeclaration]);
  }

  const first = segments[0];
  if (first === "crate") {
    const root = rustCrateRoot(fromFile);
    return root ? findModule(root, segments.slice(1)) : null;
  }
  if (first === "self") {
    return findModule(rustModuleDir(fromFile), segments.slice(1));
  }
  if (first === "super") {
    let base = rustModuleDir(fromFile);
    let index = 0;
    while (segments[index] === "super") {
      base = dirnamePosix(base);
      index += 1;
    }
    return findModule(base, segments.slice(index));
  }

  const local = findModule(rustModuleDir(fromFile), segments);
  if (local) {
    return local;
  }
  const crateRoot = rustCrateRoot(fromFile);
  return crateRoot ? findModule(crateRoot, segments) : null;
}

/** Rust 模块目录：非 mod/lib/main 文件把子模块放在同名目录下。 */
function rustModuleDir(fromFile: string): string {
  const fileName = basenamePosix(fromFile);
  const directory = dirnamePosix(fromFile);
  if (fileName === "mod.rs" || fileName === "lib.rs" || fileName === "main.rs") {
    return directory;
  }
  const extension = extensionPosix(fileName);
  const stem = extension ? fileName.slice(0, fileName.length - extension.length) : fileName;
  return normalizePosix(joinPosix(directory, stem));
}

function rustCrateRoot(fromFile: string): string | null {
  const marker = fromFile.indexOf("/src/");
  if (marker >= 0) {
    return fromFile.slice(0, marker + 4);
  }
  if (fromFile.startsWith("src/")) {
    return "src";
  }
  return null;
}

/** 最近的 `src` 根，用于解析包内 `#src/*` / `#internal` 别名。 */
function workspaceSourceRoot(fromFile: string): string | null {
  const marker = fromFile.indexOf("/src/");
  if (marker >= 0) {
    return fromFile.slice(0, marker + 4);
  }
  if (fromFile.startsWith("src/")) {
    return "src";
  }
  return null;
}

function resolvePackageSpecifier(
  specifier: string,
  files: ReadonlyMap<string, IndexedFile>,
  dirIndex: ReadonlyMap<string, readonly string[]>,
): string | null {
  if (specifier.startsWith("#") || specifier.startsWith("/")) {
    return null;
  }
  const parts = specifier.split("/").filter(Boolean);
  const first = parts[0];
  if (!first) {
    return null;
  }
  const scoped = first.startsWith("@");
  const packageName = scoped ? parts[1] : first;
  if (!packageName) {
    return null;
  }
  const subParts = scoped ? parts.slice(2) : parts.slice(1);
  const bases = [
    `packages/${packageName}/src`,
    `packages/${packageName}`,
    `apps/${packageName}/src`,
  ];

  for (const base of bases) {
    if (subParts.length > 0) {
      const subPath = subParts.join("/");
      const direct = resolvePathLike("", `${base}/${subPath}`, files);
      if (direct) {
        return direct;
      }
      // 子路径可能是一个目录（例如 @zcode/shared/zcode-protocol-v4）。
      const inDirectory = dirIndex.get(normalizePosix(`${base}/${subPath}`));
      if (inDirectory && inDirectory.length > 0) {
        return inDirectory[0] ?? null;
      }
      const lastName = subParts[subParts.length - 1];
      if (lastName) {
        const loose = findLooseFile(base, lastName, dirIndex);
        if (loose) {
          return loose;
        }
      }
    }
    const index = resolvePathLike("", `${base}/index`, files);
    if (index) {
      return index;
    }
  }
  return null;
}

function findLooseFile(
  directory: string,
  name: string,
  dirIndex: ReadonlyMap<string, readonly string[]>,
): string | null {
  const target = normalizeIdentifier(name);
  if (!target) {
    return null;
  }
  for (const filePath of dirIndex.get(directory) ?? []) {
    const base = basenamePosix(filePath);
    const extension = extensionPosix(base);
    const stem = extension ? base.slice(0, base.length - extension.length) : base;
    if (normalizeIdentifier(stem) === target) {
      return filePath;
    }
  }
  return null;
}

function firstExisting(
  files: ReadonlyMap<string, IndexedFile>,
  candidates: readonly string[],
): string | null {
  for (const candidate of candidates) {
    if (files.has(candidate)) {
      return candidate;
    }
  }
  return null;
}
