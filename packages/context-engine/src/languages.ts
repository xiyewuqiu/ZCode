import type { ContextLanguage } from "./contract.js";

/** `@vscode/tree-sitter-wasm/wasm/` 下的 grammar 文件名。 */
export const GRAMMAR_WASM_FILES: Readonly<Record<ContextLanguage, string>> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
  go: "tree-sitter-go.wasm",
  rust: "tree-sitter-rust.wasm",
};

export const CONTEXT_LANGUAGES: readonly ContextLanguage[] = [
  "typescript",
  "tsx",
  "javascript",
  "python",
  "go",
  "rust",
];

const EXTENSION_LANGUAGES: Readonly<Record<string, ContextLanguage>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
};

/**
 * 没有本地 grammar、但值得按文本检索的源码/配置扩展名。
 * 它们不产出符号，只参与 BM25 与 focus 邻接。
 */
const TEXT_ONLY_EXTENSIONS = new Set([
  ".astro",
  ".bash",
  ".c",
  ".cc",
  ".cfg",
  ".conf",
  ".cpp",
  ".cs",
  ".css",
  ".cxx",
  ".dart",
  ".env",
  ".graphql",
  ".groovy",
  ".h",
  ".hh",
  ".hpp",
  ".htm",
  ".html",
  ".ini",
  ".java",
  ".json",
  ".jsonc",
  ".kt",
  ".kts",
  ".less",
  ".lua",
  ".md",
  ".mdx",
  ".php",
  ".prisma",
  ".proto",
  ".ps1",
  ".rb",
  ".rss",
  ".scala",
  ".scss",
  ".sh",
  ".sql",
  ".svelte",
  ".swift",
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

  const language = EXTENSION_LANGUAGES[extension];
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
  const index = filePath.lastIndexOf("/");
  return index < 0 ? filePath : filePath.slice(index + 1);
}
