import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Language, Parser, type Node } from "web-tree-sitter";
import type { ContextEngineLogger, ContextLanguage } from "./contract.js";
import { GRAMMAR_WASM_FILES } from "./languages.js";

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
  if (vscodeMain) return join(dirname(vscodeMain), fileName);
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
