import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node } from "web-tree-sitter";
import type { ContextEngineLogger } from "./contract.js";
import { GRAMMAR_WASM_FILES, type ContextLanguage } from "./languages.js";

const requireFromHere = createRequire(import.meta.url);

const MAX_POOLED_PARSERS = 4;

interface PooledParser {
  parser: Parser;
  language: ContextLanguage | null;
}

let initializePromise: Promise<void> | null = null;
const grammarPromises = new Map<ContextLanguage, Promise<Language | null>>();
const idleParsers: PooledParser[] = [];
const waitingResolvers: Array<(entry: PooledParser) => void> = [];
let totalAllocatedParsers = 0;

function resolveExisting(specifier: string): string | null {
  try {
    return requireFromHere.resolve(specifier);
  } catch {
    return null;
  }
}

function resolveRuntimeWasm(): string | null {
  const direct = resolveExisting("web-tree-sitter/tree-sitter.wasm");
  if (direct) return direct;
  const vscodeMain = resolveExisting("@vscode/tree-sitter-wasm");
  if (vscodeMain) return join(dirname(vscodeMain), "tree-sitter.wasm");
  return null;
}

function resolveGrammarWasm(language: ContextLanguage): string | null {
  const fileName = GRAMMAR_WASM_FILES[language];
  const direct = resolveExisting(`@vscode/tree-sitter-wasm/wasm/${fileName}`);
  if (direct) return direct;
  const vscodeMain = resolveExisting("@vscode/tree-sitter-wasm");
  if (vscodeMain) {
    const inVscode = join(dirname(vscodeMain), fileName);
    if (existsSync(inVscode)) return inVscode;
  }
  // dart/kotlin/swift/scala/lua 不在 @vscode 包里，必须走包内 vendored 目录。
  return resolveVendoredGrammarWasm(fileName);
}

/**
 * 定位随包 vendored 的 grammar WASM。
 *
 * 索引内核在三种布局下都要能跑，单靠 `import.meta.url` 会在其中两种里失效：
 * 1. 源码/测试（`src/treeSitter.ts`）与 tsc 产物（`dist/treeSitter.js`）都在包根下一层，
 *    `../wasm` 命中 `packages/context-engine/wasm`；
 * 2. monorepo 里的 `@zcode/context-engine` 是 node_modules 软链，自引用 `./contract`
 *    解析到真实 `src/contract.ts`，`../wasm` 同样命中；
 * 3. 桌面端 `resources/glm/zcode.cjs` 是单文件 bundle，`import.meta.url` 指向 bundle，
 *    包目录不存在——vendored WASM 由 `stage-agent-bundle.mjs` / `desktop-runtime-manifest.mjs`
 *    暂存到 `node_modules/@zcode/context-engine-wasm/`，与 `@vscode/tree-sitter-wasm`
 *    同级的 node_modules 即该目录。
 */
function resolveVendoredGrammarWasm(fileName: string): string | null {
  const candidates: string[] = [];
  try {
    candidates.push(fileURLToPath(new URL(`../wasm/${fileName}`, import.meta.url)));
  } catch {
    // import.meta.url 非 file: 时忽略该候选
  }
  const contractPath = resolveExisting("@zcode/context-engine/contract");
  if (contractPath) {
    candidates.push(join(dirname(contractPath), "..", "wasm", fileName));
  }
  const vscodeMain = resolveExisting("@vscode/tree-sitter-wasm");
  if (vscodeMain) {
    // .../node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter.js → .../node_modules
    const nodeModulesDir = dirname(dirname(vscodeMain));
    candidates.push(join(nodeModulesDir, "@zcode", "context-engine-wasm", fileName));
  }
  const entryPath = process.argv[1];
  if (entryPath) {
    // bundled agent：resources/glm/zcode.cjs → resources/glm/wasm/
    candidates.push(join(dirname(entryPath), "wasm", fileName));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function ensureTreeSitter(): Promise<void> {
  if (initializePromise) return initializePromise;
  const promise = (async () => {
    const wasmPath = resolveRuntimeWasm();
    if (!wasmPath) {
      throw new Error(
        "Unable to resolve tree-sitter.wasm from web-tree-sitter or @vscode/tree-sitter-wasm",
      );
    }
    const options = {
      locateFile: (path: string): string => (path.endsWith(".wasm") ? wasmPath : path),
    };
    await Parser.init(options as Parameters<typeof Parser.init>[0]);
  })();
  initializePromise = promise;
  promise.catch(() => {
    if (initializePromise === promise) initializePromise = null;
  });
  return promise;
}

function loadGrammar(
  language: ContextLanguage,
  logger: ContextEngineLogger,
): Promise<Language | null> {
  const cached = grammarPromises.get(language);
  if (cached) return cached;
  const promise = (async (): Promise<Language | null> => {
    try {
      await ensureTreeSitter();
    } catch (error) {
      logger.warn("context-engine: tree-sitter runtime init failed; indexing files as text", error);
      return null;
    }
    const wasmPath = resolveGrammarWasm(language);
    if (!wasmPath) {
      logger.warn(`context-engine: grammar wasm not found for ${language}; file indexed as text`);
      return null;
    }
    try {
      return await Language.load(wasmPath);
    } catch (error) {
      logger.warn(`context-engine: failed to load ${language} grammar; file indexed as text`, error);
      return null;
    }
  })();
  grammarPromises.set(language, promise);
  return promise;
}

function acquireParser(): Promise<PooledParser> {
  const idle = idleParsers.pop();
  if (idle) return Promise.resolve(idle);
  if (totalAllocatedParsers < MAX_POOLED_PARSERS) {
    totalAllocatedParsers += 1;
    return Promise.resolve({ parser: new Parser(), language: null });
  }
  return new Promise<PooledParser>((resolve) => {
    waitingResolvers.push(resolve);
  });
}

function releaseParser(entry: PooledParser): void {
  const waiter = waitingResolvers.shift();
  if (waiter) {
    waiter(entry);
    return;
  }
  idleParsers.push(entry);
}

/**
 * 并发安全的 Tree-sitter 解析器池：共享已加载 WASM grammar，允许最多 4 路并发解析而互不污染。
 */
export async function withSyntaxTree<T>(
  language: ContextLanguage,
  source: string,
  handler: (root: Node) => T,
  logger: ContextEngineLogger,
): Promise<T | null> {
  const grammar = await loadGrammar(language, logger);
  if (!grammar) return null;

  const slot = await acquireParser();
  try {
    if (slot.language !== language) {
      try {
        slot.parser.setLanguage(grammar);
      } catch (error) {
        logger.warn(`context-engine: incompatible ${language} grammar; file indexed as text`, error);
        grammarPromises.set(language, Promise.resolve(null));
        return null;
      }
      slot.language = language;
    }
    const tree = slot.parser.parse(source);
    if (!tree) return null;
    try {
      return handler(tree.rootNode);
    } finally {
      tree.delete();
    }
  } finally {
    releaseParser(slot);
  }
}
