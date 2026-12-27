import { access, chmod, cp, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ServerTarget } from "../runtime/manifest.js";

const NODE_BUILTIN_MODULES = new Set(builtinModules);
const CONTEXT_ENGINE_PACKAGE = "@zcode/context-engine";

/** 与 SEA 和桌面共用目标资源名；打包工具不应进入 Server 的运行时闭包。 */
export async function loadTerminalRuntimeAssets() {
  return (await import(
    new URL("../../../../apps/zcode-cli/packages/cli/scripts/terminal-runtime-assets.mjs", import.meta.url).href
  )) as {
    nodePtyTargetFiles(target: ServerTarget): string[];
    unsafePointerNativePath(target: ServerTarget): string;
    verifyTuiRuntimeAssets(target: ServerTarget, resolveFile: (file: string) => string): Promise<void>;
  };
}

export async function requireRuntimeFile(root: string, file: string): Promise<void> {
  const path = join(root, file);
  const info = await stat(path).catch((cause: unknown) => {
    throw new Error(`Missing runtime file ${file} in ${root}`, { cause });
  });
  if (!info.isFile() || !info.size) throw new Error(`Invalid runtime file: ${path}`);
}

/** 动态 grammar 不属于裸 import 闭包；生产入口显式要求交付，不依赖压缩后的源码特征。 */
export async function stageContextEngineDependencies(
  options: {
    workspaceNodeModulesDir: string;
    workspacePackageDirs?: ReadonlyMap<string, string>;
    requireContextEngineAssets?: boolean;
  },
  bundleSources: readonly string[],
  nodeModulesDir: string,
): Promise<string[]> {
  // 独立 bundle 可以只用 TUI 的 web-tree-sitter。不能因为上级目录或工作区里恰好安装了
  // 索引内核，就要求它具备整个仓库的构建脚本和 grammar；合成包名同样以此包名开头。
  if (
    !options.requireContextEngineAssets &&
    !bundleSources.some(
      (source) => source.includes(CONTEXT_ENGINE_PACKAGE) || source.includes("context-engine/wasm/"),
    )
  ) {
    return [];
  }

  // workspacePackageDirs 是 pnpm workspace 的显式来源；缺省时仍从传入的 node_modules 向上解析，
  // 不能把 workspaceNodeModulesDir 当成固定 monorepo 布局再硬拼 ../packages/context-engine。
  const engine =
    options.workspacePackageDirs?.get(CONTEXT_ENGINE_PACKAGE) ??
    (await findDependencyDir(
      dirname(resolve(options.workspaceNodeModulesDir)),
      CONTEXT_ENGINE_PACKAGE,
    ));
  if (!engine) {
    throw new Error(
      `Missing production dependency in workspace: ${CONTEXT_ENGINE_PACKAGE} ` +
        `(required by context-engine runtime assets)`,
    );
  }
  // 与 stageCli 中的 notices 一样，仅组装发行包时加载仓库脚本，不引入 Server 运行时依赖。
  const { CONTEXT_ENGINE_RUNTIME_FILES, stageContextEngineAssets } = (await import(
    new URL("../../../../scripts/context-engine-assets.mjs", import.meta.url).href
  )) as {
    CONTEXT_ENGINE_RUNTIME_FILES: Record<string, readonly string[]>;
    stageContextEngineAssets(input: {
      contextEngineRoot: string;
      nodeModulesDir: string;
    }): Promise<unknown>;
  };
  // 与 Desktop/SEA 共用同一份文件白名单和摘要，缺包不走 optional 依赖的静默跳过路径。
  await stageContextEngineAssets({
    contextEngineRoot: engine,
    nodeModulesDir,
  });
  return Object.keys(CONTEXT_ENGINE_RUNTIME_FILES);
}

/**
 * 校验发行入口的真实 Node 解析结果，而不只校验 node_modules 里有文件。
 * 入口旁若存在另一份依赖，运行时会优先命中它，单纯的目录/哈希检查无法发现这种影子资产。
 */
export async function verifyStagedContextEngineDependencies(
  nodeModulesDir: string,
  entryFiles: readonly string[],
): Promise<void> {
  const { verifyContextEngineAssets } = (await import(
    new URL("../../../../scripts/context-engine-assets.mjs", import.meta.url).href
  )) as {
    verifyContextEngineAssets(
      nodeModulesDir: string,
      options: { entryFile: string },
    ): Promise<unknown>;
  };
  for (const entryFile of entryFiles) {
    // 只有 asar sidecar 不含 JS；Node 发布目录还要验证 TUI 实际解析到的绑定和包入口。
    await verifyContextEngineAssets(nodeModulesDir, { entryFile });
  }
}

/** 提取 bundle 的顶层裸模块引用，并过滤 Node 内置模块。 */
export function collectBareModuleSpecifiers(source: string): Set<string> {
  const names = new Set<string>();
  const specifierPattern =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']([^"'\n]+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = specifierPattern.exec(source)) !== null) {
    const specifier = match[1];
    if (!specifier || specifier.startsWith(".") || specifier.startsWith("/")) continue;
    if (specifier.startsWith("node:")) continue;
    const segments = specifier.split("/");
    const packageName = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
    if (!packageName || NODE_BUILTIN_MODULES.has(packageName)) continue;
    names.add(packageName);
  }
  return names;
}

async function readPackageJson(packageDir: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

async function findDependencyDir(fromDir: string, name: string): Promise<string | null> {
  let current = resolve(fromDir);
  while (true) {
    const candidate = join(current, "node_modules", ...name.split("/"));
    if ((await readPackageJson(candidate)) !== null) return await realpath(candidate);
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** 从入口包集合递归解析 production + optional dependency 闭包。 */
export async function resolveProductionPackageClosure(
  entryPackageNames: readonly string[],
  nodeModulesDir: string,
  workspacePackageDirs: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, string>> {
  const closure = new Map<string, string>();
  // 入口被移到发行根后，仍应从声明依赖的包寻找源文件。只查仓库根会漏掉 pnpm
  // 非 hoist 布局里的 playwright-core、keyring 等包。传递依赖仍由各自的父包解析。
  const entryOwners = new Map<string, string>();
  for (const owner of ["@zcode/server-cli", "@zcode/cli", "@zcode/services", "@zcode/server", "@zcode/adapters"]) {
    const directory = workspacePackageDirs.get(owner);
    if (!directory) continue;
    const manifest = await readPackageJson(directory);
    for (const name of Object.keys(manifest?.dependencies ?? {})) {
      if (!entryOwners.has(name)) entryOwners.set(name, directory);
    }
  }
  const queue: Array<{ name: string; fromDir: string; optional: boolean }> = entryPackageNames.map(
    (name) => ({
      name,
      fromDir: entryOwners.get(name) ?? dirname(resolve(nodeModulesDir)),
      optional: true,
    }),
  );

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    // Windows 下 materialize 的 workspace 链接可能只有部分目录；明确登记的源码包优先。
    const packageDir =
      workspacePackageDirs.get(item.name) ?? (await findDependencyDir(item.fromDir, item.name));
    if (!packageDir) {
      if (item.optional) continue;
      throw new Error(
        `Missing production dependency in workspace: ${item.name} (from ${item.fromDir})`,
      );
    }
    const existing = closure.get(item.name);
    if (existing) {
      // pnpm peer 依赖可能合法地解析到多个版本。发行根保留首个版本，包自身已知
      // peer 冲突的 nested node_modules 在复制阶段保留。
      continue;
    }
    closure.set(item.name, packageDir);

    const packageJson = await readPackageJson(packageDir);
    const dependencies = (packageJson?.dependencies ?? {}) as Record<string, string>;
    const optionalDependencies = (packageJson?.optionalDependencies ?? {}) as Record<
      string,
      string
    >;
    for (const dependencyName of Object.keys(dependencies)) {
      queue.push({
        name: dependencyName,
        fromDir: packageDir,
        optional: dependencyName in optionalDependencies,
      });
    }
    for (const dependencyName of Object.keys(optionalDependencies)) {
      queue.push({ name: dependencyName, fromDir: packageDir, optional: true });
    }
  }
  return closure;
}

/** node-pty 只保留运行文件与目标平台 prebuild，拒绝宿主 build 产物。 */
export function isNodePtyRuntimePath(relativePath: string, target: ServerTarget): boolean {
  const normalized = relativePath.split(sep).join("/");
  if (normalized === "" || normalized === "package.json") return true;
  // 运行文件白名单曾漏掉包内许可；模块拆分后也必须保留发行包所需声明。
  if (/^(?:LICENSE|NOTICE|COPYING)(?:[._-].*)?$/iu.test(normalized)) return true;
  if (normalized === "lib" || normalized.startsWith("lib/")) return true;
  if (normalized === "typings" || normalized.startsWith("typings/")) return true;
  return (
    normalized === "prebuilds" ||
    normalized === `prebuilds/${target}` ||
    normalized.startsWith(`prebuilds/${target}/`)
  );
}

export function isTargetSpecificPackage(packageName: string, target: ServerTarget): boolean {
  if (packageName.startsWith("@napi-rs/keyring-")) {
    const suffix = target.startsWith("linux-")
      ? "-gnu"
      : target.startsWith("win32-")
        ? "-msvc"
        : "";
    return packageName === `@napi-rs/keyring-${target}${suffix}`;
  }
  if (!packageName.startsWith("@mbears/opentui-core-")) return true;
  return packageName === `@mbears/opentui-core-${target}`;
}

export async function copyPackageDir(
  sourceDir: string,
  targetDir: string,
  filter?: (relativePath: string) => boolean,
  includeNestedNodeModules = false,
): Promise<void> {
  await cp(sourceDir, targetDir, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const relativePath = relative(sourceDir, source);
      if (relativePath === "") return true;
      if (
        !includeNestedNodeModules &&
        (relativePath === "node_modules" || relativePath.split(sep).includes("node_modules"))
      ) {
        return false;
      }
      return filter ? filter(relativePath) : true;
    },
  });
}

export async function pruneKoffiRuntime(
  sourceDir: string,
  targetDir: string,
  target: ServerTarget,
): Promise<void> {
  const [platform, architecture] = target.split("-");
  const targetKeys =
    platform === "linux"
      ? [`linux_${architecture}`, `musl_${architecture}`]
      : [`${platform}_${architecture}`];
  const sourceBuild = join(sourceDir, "build", "koffi");
  const targetBuild = join(targetDir, "build", "koffi");
  await rm(targetBuild, { recursive: true, force: true });
  await mkdir(targetBuild, { recursive: true });
  for (const targetKey of targetKeys) {
    const sourcePath = join(sourceBuild, targetKey);
    try {
      await access(sourcePath);
    } catch {
      continue;
    }
    await cp(sourcePath, join(targetBuild, targetKey), {
      recursive: true,
      dereference: true,
    });
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** 构建守卫：发行包里的 node-pty JS 与 native 必须来自同一版本。 */
export function assertNodePtyNativeMatchesJs(input: {
  target: ServerTarget;
  jsVersion: unknown;
  nativeSource: string;
  nativeVersion: unknown;
}): void {
  if (typeof input.jsVersion === "string" && input.jsVersion === input.nativeVersion) return;
  throw new Error(
    `node-pty JS ${String(input.jsVersion)} does not match native ${input.nativeSource} ` +
      `${String(input.nativeVersion)} for ${input.target}; JS and pty.node must come from the same package version`,
  );
}

export async function ensureNodePtyPrebuild(
  options: {
    target: ServerTarget;
    workspaceNodeModulesDir: string;
    workspacePackageDirs?: ReadonlyMap<string, string>;
    requiredAgentPackages?: readonly string[];
  },
  nodeModulesTargetDir: string,
): Promise<void> {
  const stagedDir = join(nodeModulesTargetDir, "node-pty");
  const prebuildDir = join(stagedDir, "prebuilds", options.target);
  let nativeSource = "node-pty";
  let nativeVersion = (await readPackageJson(stagedDir))?.version;
  // 旧版桌面打包会回填共享 node-pty。工作区即使残留 pty.node 也不能据此断定来源一致，
  // Linux 必须无条件换成对应平台包，不能从官方包清单反推残留二进制的版本。
  if (options.target.startsWith("linux-") || !(await pathExists(join(prebuildDir, "pty.node")))) {
    // Bug 原因：官方 node-pty 1.1.0 没有 linux prebuild，旧逻辑只把 @lydell 平台包
    // 1.2.0-beta.10 的 pty.node 塞进官方 1.1.0 JS。新 native 的 resize 要 5 个参数，
    // 旧 JS 只传 3 个，远端终端每次 resize 都抛 Usage 错误，尺寸停在初始值。
    // 平台包本身是同版本 node-pty 的 linux 子集（lib + prebuild），所以整包改用平台包，
    // 保证 JS 与 native 同包同版本；不改官方包已自带 prebuild 的 darwin/win32。
    nativeSource = `@lydell/node-pty-${options.target}`;
    const platformDir = await findDependencyDir(
      options.workspacePackageDirs?.get("@zcode/server") ?? dirname(resolve(options.workspaceNodeModulesDir)),
      nativeSource,
    );
    if (
      !platformDir ||
      !(await pathExists(join(platformDir, "prebuilds", options.target, "pty.node")))
    ) {
      throw new Error(`Missing node-pty prebuild for ${options.target}: install ${nativeSource}`);
    }
    if (!(await pathExists(join(platformDir, "lib", "index.js")))) {
      throw new Error(
        `${nativeSource} does not ship node-pty JS (lib/index.js); cannot pair its pty.node with matching JS`,
      );
    }
    nativeVersion = (await readPackageJson(platformDir))?.version;
    await rm(stagedDir, { recursive: true, force: true });
    await copyPackageDir(platformDir, stagedDir, (relativePath) =>
      isNodePtyRuntimePath(relativePath, options.target),
    );
  }
  assertNodePtyNativeMatchesJs({
    target: options.target,
    jsVersion: (await readPackageJson(stagedDir))?.version,
    nativeSource,
    nativeVersion,
  });
  await requireRuntimeFile(stagedDir, "lib/index.js");
  await requireRuntimeFile(prebuildDir, "pty.node");
  if (options.target.startsWith("darwin-")) {
    // Darwin 的 fork 需要可执行 helper；缺件、空文件和 chmod 失败都不能被当成可选项。
    await requireRuntimeFile(prebuildDir, "spawn-helper");
    await chmod(join(prebuildDir, "spawn-helper"), 0o755);
  }
  if (options.requiredAgentPackages?.includes("node-pty")) {
    // 正式发行须能真实创建终端，不能把仅能加载主模块的子集当作可交付的 PTY。
    const { nodePtyTargetFiles } = await loadTerminalRuntimeAssets();
    await requireRuntimeFile(stagedDir, options.target.startsWith("win32-") ? "lib/windowsTerminal.js" : "lib/unixTerminal.js");
    for (const file of nodePtyTargetFiles(options.target)) await requireRuntimeFile(stagedDir, file);
  }
}
