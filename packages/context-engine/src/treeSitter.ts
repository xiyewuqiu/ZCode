import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Language, Parser, type Node } from "web-tree-sitter";
import type { ContextEngineLogger, ContextLanguage } from "./contract.js";
import { GRAMMAR_WASM_FILES } from "./languages.js";

const requireFromHere = createRequire(import.meta.url);

let initializePromise: Promise<void> | null = null;
const grammarPromises = new Map<ContextLanguage, Promise<Language | null>>();

let parser: Parser | null = null;
let parserLanguage: ContextLanguage | null = null;
let parseMutex: Promise<void> = Promise.resolve();

function resolveExisting(specifier: string): string | null {
  try {
    return requireFromHere.resolve(specifier);
  } catch {
    return null;
  }
}

function resolveRuntimeWasm(): string | null {
  const direct = resolveExisting("web-tree-sitter/tree-sitter.wasm");
  if (direct) {
    return direct;
  }
  const vscodeMain = resolveExisting("@vscode/tree-sitter-wasm");
  if (vscodeMain) {
    return join(dirname(vscodeMain), "tree-sitter.wasm");
  }
  return null;
}

function resolveGrammarWasm(language: ContextLanguage): string | null {
  const fileName = GRAMMAR_WASM_FILES[language];
  const direct = resolveExisting(`@vscode/tree-sitter-wasm/wasm/${fileName}`);
  if (direct) {
    return direct;
  }
  const vscodeMain = resolveExisting("@vscode/tree-sitter-wasm");
  if (vscodeMain) {
    return join(dirname(vscodeMain), fileName);
  }
  return null;
}

/**
 * `Parser.init` 是模块级全局状态，只执行一次。
 * 失败时清空 promise，允许后续调用重试，而不是让引擎永久不可用。
 */
function ensureTreeSitter(): Promise<void> {
  if (initializePromise) {
    return initializePromise;
  }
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
    if (initializePromise === promise) {
      initializePromise = null;
    }
  });
  return promise;
}

/**
 * 懒加载 grammar；加载失败缓存为 null，文件继续按文本索引，
 * 不让单个缺失/损坏的 wasm 中断整个 workspace。
 */
function loadGrammar(language: ContextLanguage, logger: ContextEngineLogger): Promise<Language | null> {
  const cached = grammarPromises.get(language);
  if (cached) {
    return cached;
  }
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

function runExclusive<T>(task: () => Promise<T> | T): Promise<T> {
  const run = parseMutex.then(task);
  parseMutex = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * 串行执行解析与 AST 遍历：tree-sitter 的 Parser 实例有状态，
 * 并发解析同一实例会互相污染。读取/哈希仍可并发，只有 parse 段被串行化。
 */
export function withSyntaxTree<T>(
  language: ContextLanguage,
  source: string,
  handler: (root: Node) => T,
  logger: ContextEngineLogger,
): Promise<T | null> {
  return runExclusive(async (): Promise<T | null> => {
    const grammar = await loadGrammar(language, logger);
    if (!grammar) {
      return null;
    }
    let activeParser = parser;
    if (!activeParser) {
      activeParser = new Parser();
      parser = activeParser;
    }
    if (parserLanguage !== language) {
      try {
        activeParser.setLanguage(grammar);
      } catch (error) {
        logger.warn(`context-engine: incompatible ${language} grammar; file indexed as text`, error);
        // 标记该语言不可用，避免每个文件重复失败与刷日志。
        grammarPromises.set(language, Promise.resolve(null));
        return null;
      }
      parserLanguage = language;
    }
    const tree = activeParser.parse(source);
    if (!tree) {
      return null;
    }
    try {
      return handler(tree.rootNode);
    } finally {
      tree.delete();
    }
  });
}
