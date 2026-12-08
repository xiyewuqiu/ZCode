import type { ContextEngineLogger, ContextSymbol, RepoMapInput, RepoMapResult } from "./contract.js";
import type { IndexData, IndexedFile } from "./indexData.js";
import {
  basenamePosix,
  dirnamePosix,
  extensionPosix,
  joinPosix,
  normalizePosix,
  toWorkspaceRelative,
} from "./paths.js";
import { normalizeIdentifier } from "./tokenizer.js";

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

const PAGE_RANK_DAMPING = 0.85;
const PAGE_RANK_ITERATIONS = 24;
const MAX_SYMBOLS_PER_FILE_MAP = 14;
const MAX_METHODS_PER_FILE_MAP = 4;
const MAX_MAP_LINE_CHARS = 160;

/**
 * RepoMap：
 * 1. 把 import 说明符解析成 workspace 内的文件边；
 * 2. 以 focus 文件为 personalization 跑 PageRank；
 * 3. 按排名输出一行式符号签名，直到 token 预算（chars/4）用完。
 */
export function buildRepoMap(
  data: IndexData,
  input: RepoMapInput,
  _logger: ContextEngineLogger,
): RepoMapResult {
  const fileList = data.fileList;
  if (fileList.length === 0) {
    return { text: "", fileCount: 0, symbolCount: 0 };
  }
  const budgetTokens = Math.max(
    100,
    Math.min(200_000, Math.floor(Number.isFinite(input.budgetTokens) ? input.budgetTokens : 1_000)),
  );

  const pathToIndex = new Map<string, number>();
  const dirIndex = new Map<string, string[]>();
  for (let index = 0; index < fileList.length; index += 1) {
    const file = fileList[index];
    if (!file) {
      continue;
    }
    pathToIndex.set(file.path, index);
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

  const edges: number[][] = new Array(fileList.length);
  for (let index = 0; index < fileList.length; index += 1) {
    const file = fileList[index];
    const targets = new Set<number>();
    if (file) {
      for (const specifier of file.imports) {
        const resolved = resolveImport(
          file.path,
          specifier,
          data.files,
          dirIndex,
          data.goModulePath,
        );
        if (!resolved || resolved === file.path) {
          continue;
        }
        const targetIndex = pathToIndex.get(resolved);
        if (targetIndex !== undefined) {
          targets.add(targetIndex);
        }
      }
    }
    edges[index] = [...targets];
  }

  const personalization = buildPersonalization(fileList, pathToIndex, input);
  const ranks = pageRank(fileList.length, edges, personalization);
  const order = Array.from({ length: fileList.length }, (_, index) => index);
  order.sort((left, right) => {
    const delta = (ranks[right] ?? 0) - (ranks[left] ?? 0);
    if (delta !== 0) {
      return delta;
    }
    const leftPath = fileList[left]?.path ?? "";
    const rightPath = fileList[right]?.path ?? "";
    return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0;
  });

  const budgetChars = budgetTokens * 4;
  const chunks: string[] = [];
  let usedChars = 0;
  let fileCount = 0;
  let symbolCount = 0;

  for (const index of order) {
    const file = fileList[index];
    if (!file) {
      continue;
    }
    const symbols = selectMapSymbols(file);
    if (symbols.length === 0) {
      continue;
    }
    let block = `${file.path}\n`;
    let blockSymbols = 0;
    for (const symbol of symbols) {
      const line = `  ${formatSymbolLine(symbol)}\n`;
      if (usedChars + block.length + line.length > budgetChars) {
        break;
      }
      block += line;
      blockSymbols += 1;
    }
    if (blockSymbols === 0) {
      continue;
    }
    if (usedChars + block.length > budgetChars) {
      break;
    }
    chunks.push(block);
    usedChars += block.length;
    fileCount += 1;
    symbolCount += blockSymbols;
  }

  return { text: chunks.join("").trimEnd(), fileCount, symbolCount };
}

function selectMapSymbols(file: IndexedFile): ContextSymbol[] {
  const topLevel: ContextSymbol[] = [];
  const methods: ContextSymbol[] = [];
  for (const symbol of file.symbols) {
    if (symbol.kind === "import" || symbol.kind === "export") {
      continue;
    }
    if (symbol.containerName) {
      methods.push(symbol);
    } else {
      topLevel.push(symbol);
    }
  }
  const ordered = [
    ...topLevel.filter((symbol) => symbol.exported),
    ...topLevel.filter((symbol) => !symbol.exported),
  ];
  return [...ordered, ...methods.slice(0, MAX_METHODS_PER_FILE_MAP)].slice(
    0,
    MAX_SYMBOLS_PER_FILE_MAP,
  );
}

function formatSymbolLine(symbol: ContextSymbol): string {
  const signature = symbol.signature.length > 0 ? symbol.signature : symbol.name;
  const line = symbol.containerName ? `${symbol.containerName}.${signature}` : signature;
  if (line.length <= MAX_MAP_LINE_CHARS) {
    return line;
  }
  return `${line.slice(0, MAX_MAP_LINE_CHARS - 3)}...`;
}

function buildPersonalization(
  fileList: readonly IndexedFile[],
  pathToIndex: ReadonlyMap<string, number>,
  input: RepoMapInput,
): Float64Array {
  const size = fileList.length;
  const weights = new Float64Array(size).fill(1);
  const focusFiles = new Set<number>();
  const focusDirectories = new Set<string>();

  for (const raw of input.focusFiles ?? []) {
    const relativePath = toWorkspaceRelative(input.workspacePath, raw);
    if (!relativePath) {
      continue;
    }
    const index = pathToIndex.get(relativePath);
    if (index !== undefined) {
      focusFiles.add(index);
      weights[index] = 6;
    }
    focusDirectories.add(dirnamePosix(relativePath));
  }

  if (focusFiles.size > 0 || focusDirectories.size > 0) {
    for (let index = 0; index < size; index += 1) {
      if (focusFiles.has(index)) {
        continue;
      }
      const file = fileList[index];
      if (file && focusDirectories.has(dirnamePosix(file.path))) {
        weights[index] = 2;
      }
    }
  }

  let total = 0;
  for (const weight of weights) {
    total += weight;
  }
  if (total <= 0) {
    weights.fill(1);
    total = size;
  }
  for (let index = 0; index < size; index += 1) {
    weights[index] = (weights[index] ?? 0) / total;
  }
  return weights;
}

function pageRank(
  size: number,
  edges: readonly (readonly number[])[],
  personalization: Float64Array,
): Float64Array {
  let rank = new Float64Array(size);
  for (let index = 0; index < size; index += 1) {
    rank[index] = personalization[index] ?? 0;
  }
  let next = new Float64Array(size);
  const outDegree = edges.map((targets) => targets.length);

  for (let iteration = 0; iteration < PAGE_RANK_ITERATIONS; iteration += 1) {
    next.fill(0);
    let dangling = 0;
    for (let index = 0; index < size; index += 1) {
      const degree = outDegree[index] ?? 0;
      const value = rank[index] ?? 0;
      if (degree === 0) {
        dangling += value;
        continue;
      }
      const share = value / degree;
      for (const target of edges[index] ?? []) {
        next[target] = (next[target] ?? 0) + share;
      }
    }

    let delta = 0;
    for (let index = 0; index < size; index += 1) {
      const base = personalization[index] ?? 0;
      const value =
        (1 - PAGE_RANK_DAMPING) * base +
        PAGE_RANK_DAMPING * ((next[index] ?? 0) + dangling * base);
      delta += Math.abs(value - (rank[index] ?? 0));
      next[index] = value;
    }

    const swap = rank;
    rank = next;
    next = swap;
    if (delta < 1e-6) {
      break;
    }
  }
  return rank;
}

function resolveImport(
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
