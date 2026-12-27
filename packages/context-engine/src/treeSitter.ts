import { hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Language, Node, Parser, Tree } from "web-tree-sitter";
import type { ContextEngineLogger } from "./contract.js";
import {
  definitionForLanguage,
  type ContextLanguage,
  type ContextLanguageDefinition,
} from "./languages.js";

const RUNTIME_WASM = "web-tree-sitter/tree-sitter.wasm";
const VSCODE_WASM_PACKAGE = "@vscode/tree-sitter-wasm";
const STAGED_WASM_PACKAGE = "@zcode/context-engine-wasm";
const ENGINE_PACKAGE = "@zcode/context-engine";
const MAX_POOLED_PARSERS = 4;

type WasmReader = (specifier: string) => Promise<Uint8Array>;
interface SyntaxRuntime {
  binding: typeof import("web-tree-sitter");
  readWasm: WasmReader;
}

let runtimePromise: Promise<SyntaxRuntime | null> | undefined;
let linkTail = Promise.resolve();
// C 和 C++ 指向同一个文件。按资产共享加载，不为每个语言别名重复分配 WASM 内存。
const grammarPromises = new Map<string, Promise<Language | null>>();
const incompatibleAbi = new Map<string, string>();

function resolveOptional(from: NodeJS.Require, specifier: string): string | null {
  try {
    return from.resolve(specifier);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
}

function currentModuleEntry(): string {
  // CJS 转换后 import.meta.url 可能不存在；argv 和 cwd 由调用方控制，不能用作资产根。
  const url = import.meta.url;
  if (url?.startsWith("file:")) return fileURLToPath(url);
  if (typeof __filename === "string" && isAbsolute(__filename)) return __filename;
  throw new Error("No file-backed context-engine module entry");
}

function packagedReader(nodeModules: string): WasmReader {
  // 一旦确定发行根就直接读同一棵树。缺件不能沿父目录继续解析，借用另一版依赖。
  return (specifier) => readFile(join(nodeModules, specifier));
}

function createWasmReader(): WasmReader {
  // SEA 必须先于磁盘定位。资源缺失时由本次加载降级，不尝试可执行文件旁的包。
  const sea = process.getBuiltinModule?.("node:sea") as typeof import("node:sea") | undefined;
  if (sea?.isSea()) {
    return async (specifier) =>
      new Uint8Array(sea.getRawAsset(`context-engine/wasm/${basename(specifier)}`));
  }

  const entry = currentModuleEntry();
  const unpacked = entry.replace(/([\\/])app\.asar(?:\.unpacked)?[\\/].*$/iu, "$1app.asar.unpacked");
  if (unpacked !== entry) return packagedReader(join(unpacked, "node_modules"));

  const fromEntry = createRequire(entry);
  // 内置 Agent、远端 runtime 在入口旁暂存；独立分发的 server/ 与 agent/ 共用上一级。
  // 只认发布布局内的标记，不能让 NODE_PATH 或更上层的同名包截走开发态加载。
  const entryDir = dirname(entry);
  const roots = [join(entryDir, "node_modules"), join(entryDir, "..", "node_modules")];
  const staged = roots.find((root) =>
    resolveOptional(fromEntry, join(root, STAGED_WASM_PACKAGE, "package.json")),
  );
  if (staged) return packagedReader(staged);

  // 开发 bundle 从声明依赖的包解析；直接运行 src/ 或 dist/ 不要求另有 src/contract.ts。
  const engineEntry = /^treeSitter\.[cm]?[jt]s$/u.test(basename(entry))
    ? entry
    : resolveOptional(fromEntry, `${ENGINE_PACKAGE}/contract`);
  if (!engineEntry) {
    // 合成包整体缺失时，仍允许同一发布根中的核心与 VSCode grammar 独立工作。
    const root = roots.find((candidate) => resolveOptional(fromEntry, join(candidate, RUNTIME_WASM)));
    if (root) return packagedReader(root);
    throw new Error(`Unable to resolve ${RUNTIME_WASM} from ${entry}`);
  }

  const fromEngine = createRequire(engineEntry);
  return (specifier) => {
    if (specifier === RUNTIME_WASM) return readFile(fromEngine.resolve(RUNTIME_WASM));
    if (specifier.startsWith(`${VSCODE_WASM_PACKAGE}/`)) {
      // 与发行清单使用同一个包锚点。直接解析缺失子路径会继续向上命中另一份 grammar；
      // JS 入口本身又在 wasm/ 下，不能用它反推包根。
      const root = dirname(fromEngine.resolve(`${VSCODE_WASM_PACKAGE}/package.json`));
      return readFile(join(root, "wasm", basename(specifier)));
    }
    const local = join(dirname(engineEntry), "..", "wasm", basename(specifier));
    // Windows 开发态 materialize-workspace-links 只链接 src/dist，未链接包内 wasm 目录。
    const workspace = local.replace(
      /([\\/])node_modules[\\/]@zcode[\\/]context-engine[\\/]/u,
      "$1packages$1context-engine$1",
    );
    return readFile(workspace === local ? local : resolveOptional(fromEngine, local) ?? workspace);
  };
}

async function compileWasm(bytes: Uint8Array) {
  // 引擎只开启 ES lib，不为 WebAssembly 引入整套浏览器类型。
  const { WebAssembly } = globalThis as typeof globalThis & {
    WebAssembly: {
      compile(bytes: Uint8Array): Promise<unknown>;
      Module: { exports(module: unknown): Array<{ kind: string; name: string }> };
      Instance: new (module: unknown, imports: unknown) => { exports: unknown };
    };
  };
  const module = await WebAssembly.compile(bytes);
  return { WebAssembly, module, symbols: WebAssembly.Module.exports(module) };
}

async function initializeRuntime(): Promise<SyntaxRuntime> {
  // 绑定和 WASM 必须在同一个可恢复的加载边界内；顶层 import 缺件会使纯文本索引也无法启动。
  // 保留字面量 import 供 CLI/SEA 内联，且在 init 后通过模块对象读取实时 ABI 上下限。
  const readWasm = createWasmReader();
  const wasmBinary = await readWasm(RUNTIME_WASM);
  const { WebAssembly, module, symbols } = await compileWasm(wasmBinary);
  if (!symbols.some(({ kind, name }) => kind === "function" && name === "ts_init")) {
    throw new Error("Missing WASM export: ts_init");
  }
  const binding = await import("web-tree-sitter");
  await binding.Parser.init({
    wasmBinary,
    // 0.25 默认实例化失败会同时拒绝内部 readyPromise 和 init，单 catch 后者仍会导致
    // Host 未处理拒绝。复用已编译的核心，在 createWasm 的 Promise 执行器内同步交付实例，
    // 让链接和初始化异常只经 init 返回，不再触发二次读盘或另一条拒绝链。
    instantiateWasm(imports: unknown, receive: (instance: unknown, module: unknown) => void) {
      const instance = new WebAssembly.Instance(module, imports);
      receive(instance, module);
      return instance.exports;
    },
  } as Parameters<typeof binding.Parser.init>[0]);
  const { MIN_COMPATIBLE_VERSION, LANGUAGE_VERSION } = binding;
  if (
    !Number.isInteger(MIN_COMPATIBLE_VERSION) ||
    !Number.isInteger(LANGUAGE_VERSION) ||
    MIN_COMPATIBLE_VERSION > LANGUAGE_VERSION
  ) {
    throw new Error("Invalid tree-sitter runtime ABI range");
  }
  return { binding, readWasm };
}

function ensureRuntime(logger: ContextEngineLogger): Promise<SyntaxRuntime | null> {
  // 同一轮只初始化、告警一次。失败不缓存，修复资源后下次请求可直接重试。
  return (runtimePromise ??= initializeRuntime().catch((error) => {
    runtimePromise = undefined;
    logger.warn(`context-engine: failed to initialize ${RUNTIME_WASM}; using text`, error);
    return null;
  }));
}

async function linkGrammar(
  runtime: SyntaxRuntime,
  definition: ContextLanguageDefinition,
): Promise<Language | null> {
  const { grammarWasmFile: fileName, tier } = definition;
  const specifier =
    tier === 3
      ? `${STAGED_WASM_PACKAGE}/${fileName}`
      : `${VSCODE_WASM_PACKAGE}/wasm/${fileName}`;
  const bytes = await runtime.readWasm(specifier);
  // Language 没有 delete，重复链接同一份不兼容的 grammar 会逐文件增长 WASM 堆和函数表。
  // 只记失败字节的指纹，不缓存瞬时读盘错误；文件换新后下一次请求就能恢复。
  const rejected = incompatibleAbi.get(fileName);
  if (rejected && hash("sha256", bytes) === rejected) return null;
  // 0.25 的 Language.load 调用第一个非 scanner 的语言入口，不能只确认预期名字也存在。
  // 以实际文件名推导入口，覆盖 C# 的 c-sharp → c_sharp 和 C 复用的 cpp。
  const { symbols } = await compileWasm(bytes);
  const expected = basename(fileName, ".wasm").replaceAll("-", "_");
  const entry = symbols.find(
    ({ name }) => /^tree_sitter_\w+$/u.test(name) && !name.includes("external_scanner_"),
  );
  if (entry?.kind !== "function" || entry.name !== expected) {
    throw new Error(`Expected WASM export ${expected}, got ${entry?.name ?? "none"}`);
  }

  // 0.25 的动态链接器跨 await 共用 currentModuleWeakSymbols；仅串行链接，读盘、编译仍可并行。
  const { Language, MIN_COMPATIBLE_VERSION, LANGUAGE_VERSION } = runtime.binding;
  const loading = linkTail.then(() => Language.load(bytes));
  // 链接错误由当前请求上报，队尾只传递完成顺序，不能让坏 grammar 连带阻断后续语言。
  linkTail = loading.then(
    () => undefined,
    () => undefined,
  );
  const grammar = await loading;
  const version = grammar.abiVersion;
  if (!Number.isInteger(version) || version < MIN_COMPATIBLE_VERSION || version > LANGUAGE_VERSION) {
    incompatibleAbi.set(fileName, hash("sha256", bytes));
    throw new Error(
      `Incompatible grammar ABI ${version}; expected ${MIN_COMPATIBLE_VERSION}–${LANGUAGE_VERSION}`,
    );
  }
  incompatibleAbi.delete(fileName);
  return grammar;
}

function loadGrammar(
  runtime: SyntaxRuntime,
  definition: ContextLanguageDefinition,
): Promise<Language | null> {
  const fileName = definition.grammarWasmFile;
  const cached = grammarPromises.get(fileName);
  if (cached) return cached;

  const pending = linkGrammar(runtime, definition);
  grammarPromises.set(fileName, pending);
  return pending;
}

// 先借固定槽位，再构造 Parser。构造或销毁抛错也能归还空槽，避免等待者永久挂起。
interface ParserSlot {
  parser: Parser | null;
}
const idleSlots = Array.from({ length: MAX_POOLED_PARSERS }, (): ParserSlot => ({ parser: null }));
const waitingResolvers: Array<(slot: ParserSlot) => void> = [];

function acquireSlot(): Promise<ParserSlot> {
  const idle = idleSlots.pop();
  if (idle) return Promise.resolve(idle);
  return new Promise<ParserSlot>((resolve) => {
    waitingResolvers.push(resolve);
  });
}

function releaseSlot(slot: ParserSlot): void {
  const waiter = waitingResolvers.shift();
  if (waiter) waiter(slot);
  else idleSlots.push(slot);
}

export async function withSyntaxTree<T>(
  language: ContextLanguage | null | undefined,
  source: string,
  handler: (root: Node) => T | Promise<T>,
  logger: ContextEngineLogger,
): Promise<T | null> {
  // 纯文本没有语言；旧索引中的未知 id 也不能启动运行时，更不能加载名为 undefined 的资产。
  if (language == null) return null;
  const definition = definitionForLanguage(language);
  if (!definition) {
    logger.warn("context-engine: no registered grammar; using text", language);
    return null;
  }
  const runtime = await ensureRuntime(logger);
  if (!runtime) return null;

  const fileName = definition.grammarWasmFile;
  const pending = loadGrammar(runtime, definition);
  let grammar: Language | null = null;
  try {
    grammar = await pending;
  } catch (error) {
    if (grammarPromises.get(fileName) === pending) {
      logger.warn(`context-engine: failed to load ${fileName} for ${language}; using text`, error);
    }
  } finally {
    if (!grammar && grammarPromises.get(fileName) === pending) grammarPromises.delete(fileName);
  }
  if (!grammar) return null;

  const slot = await acquireSlot();
  let tree: Tree | null = null;
  try {
    let root: Node;
    try {
      const parser = (slot.parser ??= new runtime.binding.Parser());
      if (parser.language !== grammar) {
        try {
          parser.setLanguage(grammar);
        } catch (error) {
          // 只淘汰当前加载；排队中的旧请求不能删掉修复后已重载的 grammar。
          if (grammarPromises.get(fileName) === pending) grammarPromises.delete(fileName);
          throw error;
        }
      }
      tree = parser.parse(source);
      if (!tree) throw new Error("Tree-sitter returned no syntax tree");
      root = tree.rootNode;
      if (!root) throw new Error("Tree-sitter returned no root node");
    } catch (error) {
      // 中断过的 parser 会在下次 parse 续跑旧输入，不能交给下个文件；单文件异常不清空 grammar。
      const failed = slot.parser;
      slot.parser = null;
      try {
        failed?.delete();
      } catch (cleanupError) {
        logger.warn("context-engine: failed to delete parser", cleanupError);
      }
      logger.warn(`context-engine: ${language} AST failed (${fileName}); using text`, error);
      return null;
    }
    // 只有取到根节点才进入提取器。同步异常和异步拒绝都交给文件层保留旧索引，不冒充缺 grammar。
    return await handler(root);
  } finally {
    // 清理异常不能覆盖提取器原始异常，或让排队的文件永久失去槽位。
    try {
      tree?.delete();
    } catch (cleanupError) {
      logger.warn("context-engine: failed to delete syntax tree", cleanupError);
    } finally {
      releaseSlot(slot);
    }
  }
}
