import type { ContextEdge, ContextSymbol } from "./contract.js";
import type { ExtractedReferenceDraft } from "./extract/shared.js";
import {
  basenamePosix,
  dirnamePosix,
  extensionPosix,
  joinPosix,
  normalizePosix,
} from "./paths.js";
import { normalizeIdentifier } from "./tokenizer.js";
import type { WorkspaceConfigResolver } from "./workspaceConfigResolver.js";

/**
 * 模块说明符解析与全工作区引用图构建（V2）。
 *
 * - 优先走 `WorkspaceConfigResolver`（解析 tsconfig `baseUrl`/`paths` 与 package.json `imports`/`exports`）；
 * - 再退回相对路径、TS/JS NodeNext `.js -> .ts` 重写、Go/Python/Rust 语言规则与 Monorepo 约定；
 * - 同步将 AST 提取的调用/类型/JSX 引用解析到目标文件（基于本文件 imports 或唯一导出符号表）。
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

const TS_JS_REWRITES: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

const MAX_IMPORT_EDGES = 300_000;

export interface ImportFileEntry {
  path: string;
  imports: readonly string[];
}

export interface ImportGraph {
  targetsByFile: ReadonlyMap<string, readonly string[]>;
  importersByFile: ReadonlyMap<string, readonly string[]>;
}

function buildDirectoryIndex(paths: Iterable<string>): Map<string, string[]> {
  const dirIndex = new Map<string, string[]>();
  for (const filePath of paths) {
    const directory = dirnamePosix(filePath);
    const bucket = dirIndex.get(directory);
    if (bucket) {
      bucket.push(filePath);
    } else {
      dirIndex.set(directory, [filePath]);
    }
  }
  for (const bucket of dirIndex.values()) {
    bucket.sort();
  }
  return dirIndex;
}

export function buildImportGraph(
  files: readonly ImportFileEntry[],
  knownPaths: ReadonlySet<string>,
  goModulePath: string | null,
  configResolver?: WorkspaceConfigResolver | null,
  directoryIndex?: ReadonlyMap<string, readonly string[]>,
): ImportGraph {
  const dirIndex = directoryIndex ?? buildDirectoryIndex(knownPaths);
  const targetsByFile = new Map<string, string[]>();
  const importersByFile = new Map<string, string[]>();
  const hasFile = (p: string) => knownPaths.has(p);
  let edgeCount = 0;

  outer: for (const file of files) {
    const targets = new Set<string>();
    for (const specifier of file.imports) {
      if (edgeCount >= MAX_IMPORT_EDGES) break outer;
      const resolved = resolveImportSpecifier(
        file.path,
        specifier,
        hasFile,
        dirIndex,
        goModulePath,
        configResolver,
      );
      if (!resolved || resolved === file.path || targets.has(resolved)) continue;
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

export function resolveImportSpecifier(
  fromFile: string,
  rawSpecifier: string,
  hasFile: (path: string) => boolean,
  dirIndex: ReadonlyMap<string, readonly string[]>,
  goModulePath: string | null,
  configResolver?: WorkspaceConfigResolver | null,
): string | null {
  let specifier = rawSpecifier.trim();
  if (!specifier) return null;
  const queryStart = specifier.search(/[?#]/u);
  if (queryStart > 0) {
    // 保留 `#` 开头（package.json `#src/*`），只剥除路径后缀 `?raw` / `#hash`。
    specifier = specifier.slice(0, queryStart);
  }
  if (!specifier) return null;

  if (specifier.startsWith(".")) {
    if (fromFile.endsWith(".py")) {
      return resolvePythonImport(fromFile, specifier, hasFile);
    }
    return resolvePathLike(fromFile, specifier, hasFile);
  }

  if (fromFile.endsWith(".rs")) {
    const rust = resolveRustImport(fromFile, specifier, hasFile);
    if (rust) return rust;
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
    const pythonAbsolute = resolvePythonAbsolute(specifier, hasFile);
    if (pythonAbsolute) return pythonAbsolute;
  }

  if (configResolver) {
    const configured = configResolver.resolveSpecifier(fromFile, specifier, hasFile, (base, hf) =>
      resolvePathLike("", base, hf),
    );
    if (configured) return configured;
  }

  if (specifier.startsWith("#")) {
    const sourceRoot = workspaceSourceRoot(fromFile);
    if (sourceRoot) {
      const subPath = specifier.replace(/^#/u, "").replace(/^src\//u, "");
      const resolved = resolvePathLike("", `${sourceRoot}/${subPath}`, hasFile);
      if (resolved) return resolved;
    }
    return null;
  }

  const rootRelative = resolvePathLike("", specifier, hasFile);
  if (rootRelative) return rootRelative;

  return resolvePackageSpecifier(specifier, hasFile, dirIndex);
}

export interface FileReferenceInput {
  filePath: string;
  imports: readonly string[];
  references: readonly ExtractedReferenceDraft[];
}

export interface WorkspaceEdgeResolver {
  resolve(files: readonly FileReferenceInput[]): { importGraph: ImportGraph; edges: ContextEdge[] };
}

/**
 * 为一轮全量边构建准备稳定的工作区快照。
 * 目录索引和导出符号索引只构造一次，窗口化 resolve 不再重复扫描全仓符号。
 */
export function createWorkspaceEdgeResolver(input: {
  symbolsByFile: ReadonlyMap<string, readonly ContextSymbol[]>;
  knownPaths: ReadonlySet<string>;
  goModulePath: string | null;
  configResolver?: WorkspaceConfigResolver | null;
}): WorkspaceEdgeResolver {
  const directoryIndex = buildDirectoryIndex(input.knownPaths);
  const exportedFilesBySymbol = new Map<string, Set<string>>();
  for (const [filePath, symbols] of input.symbolsByFile) {
    for (const sym of symbols) {
      if (!sym.exported) continue;
      let set = exportedFilesBySymbol.get(sym.name);
      if (!set) {
        set = new Set<string>();
        exportedFilesBySymbol.set(sym.name, set);
      }
      set.add(filePath);
    }
  }

  return {
    resolve(files) {
      const importGraph = buildImportGraph(
        files.map((f) => ({ path: f.filePath, imports: f.imports })),
        input.knownPaths,
        input.goModulePath,
        input.configResolver,
        directoryIndex,
      );
      const edges: ContextEdge[] = [];
      for (const [sourceFile, targets] of importGraph.targetsByFile) {
        for (const targetFile of targets) {
          edges.push({
            sourceFile,
            targetFile,
            targetSymbol: basenamePosix(targetFile),
            kind: "import",
            line: 1,
          });
        }
      }

      for (const file of files) {
        const importedTargets = importGraph.targetsByFile.get(file.filePath) ?? [];
        const localSymbols = input.symbolsByFile.get(file.filePath) ?? [];
        for (const ref of file.references) {
          let targetFile: string | undefined;
          // 1. 优先查本文件显式 import 链中定义了 targetSymbol 的目标文件。
          for (const impTarget of importedTargets) {
            const syms = input.symbolsByFile.get(impTarget);
            if (syms?.some((s) => s.name === ref.targetSymbol)) {
              targetFile = impTarget;
              break;
            }
          }
          // 2. 若未在直接 import 中命中，则看是否指向本文件内另一声明。
          if (!targetFile && localSymbols.some((s) => s.name === ref.targetSymbol)) {
            targetFile = file.filePath;
          }
          // 3. 仅在全局存在唯一导出者时建立跨文件参考边。
          if (!targetFile) {
            const candidates = exportedFilesBySymbol.get(ref.targetSymbol);
            if (candidates && candidates.size === 1) {
              targetFile = candidates.values().next().value;
            }
          }
          edges.push({
            sourceFile: file.filePath,
            ...(ref.sourceSymbol ? { sourceSymbol: ref.sourceSymbol } : {}),
            ...(targetFile ? { targetFile } : {}),
            targetSymbol: ref.targetSymbol,
            kind: ref.kind,
            line: ref.line,
          });
        }
      }
      return { importGraph, edges };
    },
  };
}

/**
 * 把文件名与 AST 符号引用解析为统一的有向图边。
 * 保留单次调用入口，窗口化构建由 createWorkspaceEdgeResolver 复用工作区索引。
 */
export function resolveAllWorkspaceEdges(input: {
  files: readonly FileReferenceInput[];
  symbolsByFile: ReadonlyMap<string, readonly ContextSymbol[]>;
  knownPaths: ReadonlySet<string>;
  goModulePath: string | null;
  configResolver?: WorkspaceConfigResolver | null;
}): { importGraph: ImportGraph; edges: ContextEdge[] } {
  return createWorkspaceEdgeResolver(input).resolve(input.files);
}

function resolvePathLike(
  fromFile: string,
  specifier: string,
  hasFile: (path: string) => boolean,
): string | null {
  const base = specifier.startsWith("/")
    ? normalizePosix(specifier.slice(1))
    : normalizePosix(joinPosix(dirnamePosix(fromFile), specifier));
  if (!base || base.startsWith("..")) return null;
  if (hasFile(base)) return base;

  const extension = extensionPosix(base);
  const rewrites = extension ? TS_JS_REWRITES[extension] : undefined;
  if (rewrites) {
    const stem = base.slice(0, base.length - extension.length);
    for (const replacement of rewrites) {
      const candidate = `${stem}${replacement}`;
      if (hasFile(candidate)) return candidate;
    }
  }

  for (const candidateExtension of MODULE_EXTENSIONS) {
    const candidate = `${base}${candidateExtension}`;
    if (hasFile(candidate)) return candidate;
  }
  for (const candidateExtension of MODULE_EXTENSIONS) {
    const candidate = `${base}/index${candidateExtension}`;
    if (hasFile(candidate)) return candidate;
  }
  return null;
}

function resolvePythonImport(
  fromFile: string,
  specifier: string,
  hasFile: (path: string) => boolean,
): string | null {
  const match = /^(\.+)([\s\S]*)$/u.exec(specifier);
  if (!match) return null;
  const dots = match[1]?.length ?? 0;
  const rest = (match[2] ?? "").replace(/^\./u, "").replace(/\./gu, "/");
  let base = dirnamePosix(fromFile);
  for (let level = 1; level < dots; level += 1) {
    base = dirnamePosix(base);
  }
  if (!rest) {
    const initFile = joinPosix(base, "__init__.py");
    return hasFile(initFile) ? initFile : null;
  }
  const modulePath = normalizePosix(joinPosix(base, rest));
  return firstExisting(hasFile, [
    `${modulePath}.py`,
    `${modulePath}.pyi`,
    joinPosix(modulePath, "__init__.py"),
  ]);
}

function resolvePythonAbsolute(specifier: string, hasFile: (path: string) => boolean): string | null {
  const modulePath = normalizePosix(specifier.replace(/\./gu, "/"));
  if (!modulePath) return null;
  return firstExisting(hasFile, [
    `${modulePath}.py`,
    `${modulePath}.pyi`,
    joinPosix(modulePath, "__init__.py"),
  ]);
}

function resolveRustImport(
  fromFile: string,
  specifier: string,
  hasFile: (path: string) => boolean,
): string | null {
  const moduleDeclaration = specifier.startsWith("mod::") ? specifier.slice("mod::".length) : null;
  const segments = moduleDeclaration
    ? []
    : specifier.replace(/^::/u, "").split("::").filter(Boolean);
  if (!moduleDeclaration && segments.length === 0) return null;

  const findModule = (root: string, parts: readonly string[]): string | null => {
    for (let length = parts.length; length > 0; length -= 1) {
      const candidateBase = normalizePosix(joinPosix(root, parts.slice(0, length).join("/")));
      if (!candidateBase || candidateBase.startsWith("..")) continue;
      const found = firstExisting(hasFile, [
        `${candidateBase}.rs`,
        joinPosix(candidateBase, "mod.rs"),
      ]);
      if (found) return found;
    }
    return null;
  };

  if (moduleDeclaration) return findModule(rustModuleDir(fromFile), [moduleDeclaration]);

  const first = segments[0];
  if (first === "crate") {
    const root = rustCrateRoot(fromFile);
    return root ? findModule(root, segments.slice(1)) : null;
  }
  if (first === "self") return findModule(rustModuleDir(fromFile), segments.slice(1));
  if (first === "super") {
    let base = rustModuleDir(fromFile);
    let index = 0;
    while (segments[index] === "super") {
      base = dirnamePosix(base);
      index += 1;
    }
    return findModule(base, segments.slice(index));
  }

  return (
    findModule(rustModuleDir(fromFile), segments) ??
    (() => {
      const crateRoot = rustCrateRoot(fromFile);
      return crateRoot ? findModule(crateRoot, segments) : null;
    })()
  );
}

function rustModuleDir(fromFile: string): string {
  const fileName = basenamePosix(fromFile);
  const directory = dirnamePosix(fromFile);
  if (fileName === "mod.rs" || fileName === "lib.rs" || fileName === "main.rs") return directory;
  const extension = extensionPosix(fileName);
  const stem = extension ? fileName.slice(0, fileName.length - extension.length) : fileName;
  return normalizePosix(joinPosix(directory, stem));
}

function rustCrateRoot(fromFile: string): string | null {
  const marker = fromFile.indexOf("/src/");
  if (marker >= 0) return fromFile.slice(0, marker + 4);
  if (fromFile.startsWith("src/")) return "src";
  return null;
}

function workspaceSourceRoot(fromFile: string): string | null {
  const marker = fromFile.indexOf("/src/");
  if (marker >= 0) return fromFile.slice(0, marker + 4);
  if (fromFile.startsWith("src/")) return "src";
  return null;
}

function resolvePackageSpecifier(
  specifier: string,
  hasFile: (path: string) => boolean,
  dirIndex: ReadonlyMap<string, readonly string[]>,
): string | null {
  const parts = specifier.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  const packageName = parts[0]?.startsWith("@") ? parts[1] : parts[0];
  if (!packageName) return null;
  const subParts = parts[0]?.startsWith("@") ? parts.slice(2) : parts.slice(1);
  const bases = [
    `packages/${packageName}/src`,
    `packages/${packageName}`,
    `apps/${packageName}/src`,
    `apps/zcode-cli/packages/${packageName}/src`,
  ];

  for (const base of bases) {
    if (subParts.length > 0) {
      const subPath = subParts.join("/");
      const direct = resolvePathLike("", `${base}/${subPath}`, hasFile);
      if (direct) return direct;
      const inDirectory = dirIndex.get(normalizePosix(`${base}/${subPath}`));
      if (inDirectory && inDirectory.length > 0) return inDirectory[0] ?? null;
      const lastName = subParts[subParts.length - 1];
      if (lastName) {
        const loose = findLooseFile(base, lastName, dirIndex);
        if (loose) return loose;
      }
    }
    const index = resolvePathLike("", `${base}/index`, hasFile);
    if (index) return index;
  }
  return null;
}

function findLooseFile(
  directory: string,
  name: string,
  dirIndex: ReadonlyMap<string, readonly string[]>,
): string | null {
  const target = normalizeIdentifier(name);
  if (!target) return null;
  for (const filePath of dirIndex.get(directory) ?? []) {
    const base = basenamePosix(filePath);
    const extension = extensionPosix(base);
    const stem = extension ? base.slice(0, base.length - extension.length) : base;
    if (normalizeIdentifier(stem) === target) return filePath;
  }
  return null;
}

function firstExisting(hasFile: (path: string) => boolean, candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (hasFile(candidate)) return candidate;
  }
  return null;
}
