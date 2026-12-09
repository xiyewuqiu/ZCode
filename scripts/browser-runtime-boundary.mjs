import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { extname, join } from "node:path";

const NODE_BUILTIN_NAME_SET = new Set(
  builtinModules.flatMap((name) => {
    const clean = name.startsWith("node:") ? name.slice(5) : name;
    return [clean, clean.split("/")[0]];
  }),
);

export const NODE_ONLY_WORKSPACE_SUBPATHS = new Set([
  "@zcode/shared/node",
  "@zcode/shared/credential-security",
  "@zcode/shared/sqlite-storage",
  "@zcode/services/node",
  "@zcode/services/storage-startup",
  "@zcode/services/cua-permission-broker",
  "@zcode/services/process/processTreeTerminator",
]);

const NODE_ONLY_WORKSPACE_FILE_PATTERNS = [
  /packages[/\\]shared[/\\]src[/\\](?:node\.ts|node[/\\]|credential-security[/\\](?!contract\.ts)|sqlite-storage[/\\])/,
  /packages[/\\]services[/\\]src[/\\](?:node\.ts|project-storage[/\\](?!.*contract\.ts$)|cua-permission-broker[/\\](?:index\.ts|windowsCua|cuaPipSessionService\.ts|cuaAgentAdmissionGate\.ts|cuaStandaloneStatusLaunch\.ts)|process[/\\]processTreeTerminator\.ts)/,
];

export const FORBIDDEN_BROWSER_PACKAGES = new Set([
  "electron",
  "@napi-rs/keyring",
  "@vscode/tree-sitter-wasm",
  "web-tree-sitter",
  "node-pty",
  "ssh2",
  "playwright",
  "playwright-core",
  "koffi",
  "sharp",
]);

export function isForbiddenBrowserSpecifier(specifier) {
  if (!specifier || specifier.startsWith("\0")) {
    return false;
  }

  if (specifier.startsWith("node:") || NODE_BUILTIN_NAME_SET.has(specifier)) {
    return true;
  }

  if (NODE_ONLY_WORKSPACE_SUBPATHS.has(specifier)) {
    return true;
  }

  if (
    specifier.startsWith("electron/") ||
    specifier.startsWith("@napi-rs/keyring-") ||
    specifier.startsWith("@lydell/node-pty-") ||
    specifier.startsWith("@img/sharp-")
  ) {
    return true;
  }

  if (FORBIDDEN_BROWSER_PACKAGES.has(specifier)) {
    return true;
  }

  for (const pkg of FORBIDDEN_BROWSER_PACKAGES) {
    if (specifier.startsWith(`${pkg}/`)) {
      return true;
    }
  }

  return false;
}

const BUILT_BROWSER_LEAK_PATTERNS = [
  {
    name: "vite-browser-external-node-stub",
    regex: /__vite-browser-external:(?:node:)?[a-z0-9_/-]+|has been externalized for browser compatibility/,
  },
  {
    name: "direct-node-builtin-import",
    regex: /\bfrom\s*["']node:(?:async_hooks|child_process|crypto|fs|module|net|os|path|sqlite|timers|worker_threads)["']/,
  },
  {
    name: "async-local-storage-usage",
    regex: /\bnew\s+(?:[A-Za-z_$][\w$]*\.)?AsyncLocalStorage\b/,
  },
  {
    name: "node-only-workspace-subpath",
    regex: /@zcode\/(?:shared\/(?:node|credential-security|sqlite-storage)|services\/(?:node|storage-startup|cua-permission-broker))/,
  },
];

export function findBuiltBrowserChunkViolations(chunks) {
  const violations = [];
  for (const chunk of chunks) {
    const fileLabel = chunk.file ?? chunk.filePath ?? "<chunk>";
    for (const imported of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
      if (isForbiddenBrowserSpecifier(imported)) {
        violations.push({
          file: fileLabel,
          rule: "forbidden-chunk-import",
          snippet: imported,
        });
      }
    }

    for (const moduleId of chunk.moduleIds ?? []) {
      const normalized = moduleId.split("?")[0] ?? moduleId;
      if (NODE_ONLY_WORKSPACE_FILE_PATTERNS.some((pattern) => pattern.test(normalized))) {
        violations.push({
          file: fileLabel,
          rule: "node-only-module-bundled",
          snippet: normalized,
        });
      }
    }

    const code = chunk.code ?? (chunk.filePath ? readFileSync(chunk.filePath, "utf8") : "");
    for (const pattern of BUILT_BROWSER_LEAK_PATTERNS) {
      const match = pattern.regex.exec(code);
      if (match) {
        violations.push({
          file: fileLabel,
          rule: pattern.name,
          snippet: match[0],
        });
      }
    }
  }
  return violations;
}

export function assertBuiltBrowserDirectoryClean(directory) {
  if (!existsSync(directory)) {
    return;
  }
  const chunks = [];
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && [".js", ".mjs"].includes(extname(entry.name))) {
        chunks.push({ filePath: fullPath });
      }
    }
  }
  walk(directory);

  const violations = findBuiltBrowserChunkViolations(chunks);
  if (violations.length > 0) {
    const details = violations
      .slice(0, 10)
      .map((item) => `${item.rule} in ${item.file}: ${item.snippet}`)
      .join("\n- ");
    throw new Error(`[browser-runtime-boundary] Browser build output failed invariant checks:\n- ${details}`);
  }
}

/**
 * Shared Vite plugin for desktop and web renderers that enforces both resolve-time
 * and emitted-bundle isolation against Node built-ins, Electron, and Node-only subpaths.
 */
export function createBrowserRuntimeBoundaryPlugin() {
  return {
    name: "zcode:browser-runtime-boundary",
    enforce: "pre",
    resolveId(source, importer, options) {
      if (options?.ssr) {
        return null;
      }
      if (isForbiddenBrowserSpecifier(source)) {
        const location = importer ? ` (imported from ${importer})` : "";
        this.error(
          `[browser-runtime-boundary] Forbidden non-browser dependency "${source}"${location}. Renderer bundles may only import browser-safe contracts and RPC descriptors.`,
        );
      }
      return null;
    },
    generateBundle(_outputOptions, bundle) {
      const chunks = [];
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output?.type !== "chunk") {
          continue;
        }
        chunks.push({
          file: fileName,
          code: output.code,
          imports: output.imports,
          dynamicImports: output.dynamicImports,
          moduleIds: Object.keys(output.modules ?? {}),
        });
      }
      const violations = findBuiltBrowserChunkViolations(chunks);
      if (violations.length > 0) {
        const first = violations[0];
        this.error(
          `[browser-runtime-boundary] Built chunk "${first.file}" violated "${first.rule}": ${first.snippet}`,
        );
      }
    },
  };
}
