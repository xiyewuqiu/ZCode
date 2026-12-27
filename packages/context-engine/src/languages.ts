/**
 * 语言矩阵与 grammar 注册表（v3）。
 *
 * 为什么要有注册表：V2 把语言散落在 `GRAMMAR_WASM_FILES`、`EXTENSION_LANGUAGES`、
 * `TEXT_ONLY_EXTENSIONS` 与 `extract/index.ts` 的 switch 四处，新增一种语言要改四遍，
 * 漏一处就出现「扩展名还在文本降级、符号提取器却没接上」的静默降级。
 * v3 收敛成一张数据表，扩展名、grammar、提取器、容器节点与分层全部由它派生。
 *
 * grammar 来源：
 * - `@vscode/tree-sitter-wasm`（已随 workspace 依赖安装）：typescript/tsx/javascript/
 *   python/go/rust/java/c-sharp/cpp/php/ruby/bash；
 * - 包内 vendored（`packages/context-engine/wasm/`，源自 `tree-sitter-wasms@0.1.13`，
 *   Unlicense 公有领域）：
 *   tree-sitter-dart.wasm    sha256 7f5364e4256cf7e55efd01dd52421ef2663caa8061b82659b7e4bf61064545ec
 *   tree-sitter-kotlin.wasm  sha256 b5cb00c8d06ed0f10f1dbe497205b437809d7e87db1f638721a8cfb30e044449
 *   tree-sitter-swift.wasm   sha256 41c4fdb2249a3aa6d87eed0d383081ff09725c2248b4977043a43825980ffcc7
 *   tree-sitter-scala.wasm   sha256 160cfbb8ff7220886e99ed9699abceb6d837b4cd28993b9282c7f445a0554abd
 *   tree-sitter-lua.wasm     sha256 75ef809136d610068c5b2135741d89f5df62690a3d55169203351cb7cc85727d
 * - 纯 C 复用 cpp grammar：tree-sitter-cpp 对 C 语法是超集，实测
 *   `translation_unit/function_definition/struct_specifier/enum_specifier` 节点形状一致，
 *   避免再引入一份 C grammar。
 */

/** 语言和提取器的闭集都从实际注册项推导，不能声明一种没有 grammar 的语言。 */
export type ContextLanguage = (typeof definitions)[number]["id"];
export type ContextExtractorKey = (typeof definitions)[number]["extractor"];

/**
 * 语言分层：1 = V2 已内置，2 = vscode 包已提供 grammar，3 = 包内 vendored grammar。
 * 发行清单校验来源：1/2 由 @vscode 提供，3 取包内资产；不参与检索排序。
 */
export type ContextLanguageTier = 1 | 2 | 3;

export interface ContextLanguageDefinition {
  id: ContextLanguage;
  /** 小写扩展名（含点）。 */
  extensions: readonly string[];
  grammarWasmFile: string;
  extractor: ContextExtractorKey;
  /** cAST 大跨度递归切分时允许继续下钻的容器节点类型。 */
  containerNodeTypes: readonly string[];
  tier: ContextLanguageTier;
}

// C 是唯一共享 grammar 的别名；TS、TSX 和 JS 只共享提取器，不能据此合并 grammar。
const cppGrammar = { grammarWasmFile: "tree-sitter-cpp.wasm", extractor: "cpp", tier: 2 } as const;

const definitions = [
  {
    id: "typescript",
    extensions: [".ts", ".mts", ".cts"],
    grammarWasmFile: "tree-sitter-typescript.wasm",
    extractor: "typescript",
    containerNodeTypes: [
      "export_statement",
      "abstract_class_declaration",
      "class_declaration",
      "internal_module",
      "module",
      "function_declaration",
    ],
    tier: 1,
  },
  {
    id: "tsx",
    extensions: [".tsx"],
    grammarWasmFile: "tree-sitter-tsx.wasm",
    extractor: "typescript",
    containerNodeTypes: [
      "export_statement",
      "abstract_class_declaration",
      "class_declaration",
      "function_declaration",
    ],
    tier: 1,
  },
  {
    id: "javascript",
    extensions: [".js", ".jsx", ".mjs", ".cjs"],
    grammarWasmFile: "tree-sitter-javascript.wasm",
    extractor: "typescript",
    containerNodeTypes: [
      "export_statement",
      "class_declaration",
      "function_declaration",
    ],
    tier: 1,
  },
  {
    id: "python",
    extensions: [".py", ".pyi"],
    grammarWasmFile: "tree-sitter-python.wasm",
    extractor: "python",
    containerNodeTypes: ["decorated_definition", "class_definition", "function_definition"],
    tier: 1,
  },
  {
    id: "go",
    extensions: [".go"],
    grammarWasmFile: "tree-sitter-go.wasm",
    extractor: "go",
    containerNodeTypes: [
      "type_declaration",
      "const_declaration",
      "var_declaration",
      "function_declaration",
      "method_declaration",
    ],
    tier: 1,
  },
  {
    id: "rust",
    extensions: [".rs"],
    grammarWasmFile: "tree-sitter-rust.wasm",
    extractor: "rust",
    containerNodeTypes: [
      "impl_item",
      "trait_item",
      "mod_item",
      "struct_item",
      "enum_item",
      "function_item",
    ],
    tier: 1,
  },
  {
    id: "java",
    extensions: [".java"],
    grammarWasmFile: "tree-sitter-java.wasm",
    extractor: "java",
    containerNodeTypes: [
      "class_declaration",
      "interface_declaration",
      "enum_declaration",
      "record_declaration",
      "class_body",
      "interface_body",
      "enum_body",
    ],
    tier: 2,
  },
  {
    id: "csharp",
    extensions: [".cs"],
    grammarWasmFile: "tree-sitter-c-sharp.wasm",
    extractor: "csharp",
    containerNodeTypes: [
      "class_declaration",
      "struct_declaration",
      "interface_declaration",
      "record_declaration",
      "enum_declaration",
      "namespace_declaration",
      "file_scoped_namespace_declaration",
      "declaration_list",
    ],
    tier: 2,
  },
  {
    id: "cpp",
    extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h"],
    ...cppGrammar,
    containerNodeTypes: [
      "namespace_definition",
      "class_specifier",
      "struct_specifier",
      "union_specifier",
      "enum_specifier",
      "linkage_specification",
      "declaration_list",
      "field_declaration_list",
      "function_definition",
    ],
  },
  {
    id: "c",
    extensions: [".c"],
    ...cppGrammar,
    containerNodeTypes: [
      "struct_specifier",
      "union_specifier",
      "enum_specifier",
      "declaration_list",
      "field_declaration_list",
      "function_definition",
    ],
  },
  {
    id: "php",
    extensions: [".php"],
    grammarWasmFile: "tree-sitter-php.wasm",
    extractor: "php",
    containerNodeTypes: [
      "class_declaration",
      "interface_declaration",
      "trait_declaration",
      "enum_declaration",
      "declaration_list",
      "function_definition",
      "method_declaration",
    ],
    tier: 2,
  },
  {
    id: "ruby",
    extensions: [".rb"],
    grammarWasmFile: "tree-sitter-ruby.wasm",
    extractor: "ruby",
    containerNodeTypes: ["class", "module", "body_statement", "singleton_method", "method"],
    tier: 2,
  },
  {
    id: "bash",
    extensions: [".sh", ".bash"],
    grammarWasmFile: "tree-sitter-bash.wasm",
    extractor: "bash",
    containerNodeTypes: ["function_definition", "compound_statement"],
    tier: 2,
  },
  {
    id: "dart",
    extensions: [".dart"],
    grammarWasmFile: "tree-sitter-dart.wasm",
    extractor: "dart",
    containerNodeTypes: [
      "class_definition",
      "mixin_declaration",
      "enum_declaration",
      "extension_declaration",
      "class_body",
      "extension_body",
      "enum_body",
      "function_body",
      "block",
    ],
    tier: 3,
  },
  {
    id: "kotlin",
    extensions: [".kt", ".kts"],
    grammarWasmFile: "tree-sitter-kotlin.wasm",
    extractor: "kotlin",
    containerNodeTypes: [
      "class_declaration",
      "object_declaration",
      "companion_object",
      "class_body",
      "function_declaration",
      "function_body",
    ],
    tier: 3,
  },
  {
    id: "swift",
    extensions: [".swift"],
    grammarWasmFile: "tree-sitter-swift.wasm",
    extractor: "swift",
    containerNodeTypes: [
      "class_declaration",
      "protocol_declaration",
      "class_body",
      "enum_class_body",
      "protocol_body",
      "function_body",
    ],
    tier: 3,
  },
  {
    id: "scala",
    extensions: [".scala"],
    grammarWasmFile: "tree-sitter-scala.wasm",
    extractor: "scala",
    containerNodeTypes: [
      "class_definition",
      "trait_definition",
      "object_definition",
      "template_body",
      "function_definition",
    ],
    tier: 3,
  },
  {
    id: "lua",
    extensions: [".lua"],
    grammarWasmFile: "tree-sitter-lua.wasm",
    extractor: "lua",
    containerNodeTypes: [
      "function_definition_statement",
      "local_function_definition_statement",
      "block",
    ],
    tier: 3,
  },
] as const;

export const LANGUAGE_REGISTRY: readonly ContextLanguageDefinition[] = Object.freeze(definitions);

// 公开注册表和派生索引必须始终指向同一份定义。空原型防止旧库里的 constructor、
// __proto__ 等未知语言被误当作文件名传给加载器。
const byLanguage = Object.create(null) as Record<ContextLanguage, ContextLanguageDefinition>;
const grammarFiles = Object.create(null) as Record<ContextLanguage, string>;
const extensionLanguages = new Map<string, ContextLanguage>();
for (const definition of LANGUAGE_REGISTRY) {
  Object.freeze(definition.extensions);
  Object.freeze(definition.containerNodeTypes);
  byLanguage[definition.id] = Object.freeze(definition);
  grammarFiles[definition.id] = definition.grammarWasmFile;
  for (const extension of definition.extensions) extensionLanguages.set(extension, definition.id);
}

/** `@vscode/tree-sitter-wasm/wasm/` 或包内 vendored 目录下的 grammar 文件名。 */
export const GRAMMAR_WASM_FILES: Readonly<Record<ContextLanguage, string>> = Object.freeze(grammarFiles);

export const CONTEXT_LANGUAGES: readonly ContextLanguage[] = Object.freeze(
  LANGUAGE_REGISTRY.map((definition) => definition.id),
);

/** 加载器按语言取完整定义，不从文件名反查来源，也不把提取器键当语言别名。 */
export function definitionForLanguage(language: unknown): ContextLanguageDefinition | undefined {
  return typeof language === "string" ? byLanguage[language as ContextLanguage] : undefined;
}

/** 语言 → 符号提取器键（`extract/index.ts` 据此分派，避免再手写一遍 switch 映射）。 */
export function extractorForLanguage(language: ContextLanguage): ContextExtractorKey {
  return byLanguage[language]?.extractor;
}

/** 所有语言容器节点类型的并集，供 cAST 切片统一判断。 */
export const CONTEXT_CONTAINER_NODE_TYPES: ReadonlySet<string> = new Set([
  // 跨语言通用包装节点（V2 既有集合，保持行为不变）
  "export_statement",
  "decorated_definition",
  "class_declaration",
  "abstract_class_declaration",
  "class_definition",
  "internal_module",
  "module",
  "impl_item",
  "trait_item",
  "mod_item",
  "function_declaration",
  "function_definition",
  "function_item",
  "method_definition",
  "method_declaration",
  ...LANGUAGE_REGISTRY.flatMap((definition) => definition.containerNodeTypes),
]);

/**
 * 没有本地 grammar、但值得按文本检索的源码/配置扩展名。
 * 它们不产出符号，只参与 BM25 与 focus 邻接。
 */
const TEXT_ONLY_EXTENSIONS = new Set([
  ".astro",
  ".cfg",
  ".conf",
  ".css",
  ".env",
  ".graphql",
  ".groovy",
  ".htm",
  ".html",
  ".ini",
  ".json",
  ".jsonc",
  ".less",
  ".md",
  ".mdx",
  ".prisma",
  ".proto",
  ".ps1",
  ".rss",
  ".scss",
  ".sql",
  ".svelte",
  ".toml",
  ".txt",
  ".vue",
  ".xml",
  ".yaml",
  ".yml",
  ".zsh",
]);

const TEXT_ONLY_FILENAMES = new Set([
  "dockerfile",
  "gemfile",
  "makefile",
  "procfile",
  "rakefile",
]);

/** 无论 .gitignore 如何配置都不进入索引的目录。 */
export const BLACKLISTED_DIRECTORIES = new Set([
  ".cache",
  ".git",
  ".gradle",
  ".hg",
  ".idea",
  ".next",
  ".nuxt",
  ".output",
  ".parcel-cache",
  ".pnpm-store",
  ".svelte-kit",
  ".svn",
  ".turbo",
  ".venv",
  ".vs",
  ".yarn",
  "__pycache__",
  "build",
  "coverage",
  "deriveddata",
  "dist",
  "node_modules",
  "out",
  "pods",
  "target",
  "vendor",
  "venv",
]);

/** 锁文件与生成物不参与代码检索。 */
export const BLACKLISTED_FILES = new Set([
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "pipfile.lock",
  "pnpm-lock.yaml",
  "pnpm-lock.yml",
  "poetry.lock",
  "uv.lock",
  "yarn.lock",
]);

const BINARY_EXTENSIONS = new Set([
  ".7z",
  ".a",
  ".avi",
  ".bin",
  ".bmp",
  ".bz2",
  ".class",
  ".db",
  ".dll",
  ".dylib",
  ".eot",
  ".exe",
  ".flac",
  ".gif",
  ".gz",
  ".ico",
  ".jar",
  ".jpeg",
  ".jpg",
  ".leveldb",
  ".lib",
  ".map",
  ".mov",
  ".mp3",
  ".mp4",
  ".node",
  ".o",
  ".ogg",
  ".otf",
  ".pdf",
  ".png",
  ".ppt",
  ".pptx",
  ".rar",
  ".so",
  ".sqlite",
  ".sqlite3",
  ".svg",
  ".tar",
  ".tgz",
  ".ttf",
  ".wav",
  ".webm",
  ".webp",
  ".woff",
  ".woff2",
  ".xls",
  ".xlsx",
  ".xz",
  ".zip",
  ".doc",
  ".docx",
  ".wasm",
]);

export interface DetectedFileKind {
  /** null 表示没有可用 grammar，按文本索引。 */
  language: ContextLanguage | null;
  textOnly: boolean;
}

/** 根据路径判断是否索引，以及走 AST 还是纯文本。 */
export function detectFileKind(filePath: string): DetectedFileKind | null {
  const name = basenameOfRelative(filePath);
  const lowerName = name.toLowerCase();
  const dot = lowerName.lastIndexOf(".");
  const extension = dot > 0 ? lowerName.slice(dot) : "";

  const language = extensionLanguages.get(extension);
  if (language !== undefined) {
    return { language, textOnly: false };
  }
  if (TEXT_ONLY_EXTENSIONS.has(extension)) {
    return { language: null, textOnly: true };
  }
  if (TEXT_ONLY_FILENAMES.has(lowerName)) {
    return { language: null, textOnly: true };
  }
  return null;
}

export function isBlacklistedDirectory(name: string): boolean {
  return BLACKLISTED_DIRECTORIES.has(name.toLowerCase());
}

export function isBlacklistedFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (BLACKLISTED_FILES.has(lower)) {
    return true;
  }
  if (lower.includes(".min.")) {
    return true;
  }
  const dot = lower.lastIndexOf(".");
  const extension = dot > 0 ? lower.slice(dot) : "";
  return BINARY_EXTENSIONS.has(extension);
}

function basenameOfRelative(filePath: string): string {
  // scanner 产出 `/`，但公开的 detectFileKind 也会被 Windows 调用方直接传入 `\\`。
  // 只看 POSIX 分隔符会漏掉 Dockerfile/Makefile 这类无扩展名文本文件。
  const index = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return index < 0 ? filePath : filePath.slice(index + 1);
}
