import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createRuntimeManifest, type ServerTarget } from "../runtime/manifest.js";
import { SERVER_CREDENTIAL_FORMAT } from "../contracts.js";
import {
  collectBareModuleSpecifiers,
  copyPackageDir,
  ensureNodePtyPrebuild,
  isNodePtyRuntimePath,
  isTargetSpecificPackage,
  loadTerminalRuntimeAssets,
  pruneKoffiRuntime,
  requireRuntimeFile,
  resolveProductionPackageClosure,
  stageContextEngineDependencies,
  verifyStagedContextEngineDependencies,
} from "./stageDependencies.js";
import { createComponentArchive, hashPaths, runPackagingCommand } from "./stageArchives.js";

export { collectBareModuleSpecifiers, isNodePtyRuntimePath, resolveProductionPackageClosure };

export interface StageOptions {
  target: ServerTarget;
  appVersion: string;
  /** tsup 产物目录（server-cli.js / server-core.js） */
  distDir: string;
  /** 既有 CLI/Agent bundle（zcode.cjs，自包含 CJS） */
  agentBundlePath: string;
  /** 生产 CLI 与入口一起构建的配置；不运行内置 CLI 的独立 bundle 可省略。 */
  agentProviderConfigPath?: string;
  /** 正式发布内联了索引引擎；不能靠扫描压缩后的 bundle 决定是否携带动态 grammar。 */
  requireContextEngineAssets?: boolean;
  /** 正式 CLI 外置包和目标平台原生包；独立 bundle 仍可仅按自身引用收集。 */
  requiredAgentPackages?: readonly string[];
  /** CLI 内置技能包；不依赖官方插件缓存。 */
  bundledSkillsDir: string;
  /** 已准备好的目标平台 Node 二进制 */
  nodeBinaryPath: string;
  /** 构建入口从统一合规 owner（scripts/third-party-notices.mjs）读取后传入；组件组装不能自行拼凑许可。 */
  notices: { thirdParty: string; node: string; nodeSource: string };
  /** 依赖闭包解析与复制的来源 node_modules */
  workspaceNodeModulesDir: string;
  /** 未被 pnpm 链接到 node_modules 的 workspace 包（例如 @zcode/tui）。 */
  workspacePackageDirs?: ReadonlyMap<string, string>;
  /** 发行目录的输出父目录 */
  outputDir: string;
  /** 已准备好的 native search tools 根目录（tools/<id>/<binary>）。 */
  nativeToolsDir?: string;
  /** 官方插件源码或已 seed 的 packages 目录。 */
  officialPluginsDir?: string;
  /** 正式发布需要 Browser Use / CUA 共享宿主；自定义插件集合可不提供。 */
  requireNodeReplHost?: boolean;
  /** 是否同时产出整包（默认 true） */
  archive?: boolean;
  /** 是否生成独立组件归档（默认 true）；关闭时仍保留组件内容哈希和大小。 */
  componentArchives?: boolean;
}

export interface StagedRelease {
  releaseDir: string;
  archivePath: string | null;
  componentArchivePaths: string[];
  packagedDependencies: string[];
}

const POSIX_LAUNCHER = `#!/bin/sh
# 由 zcode-server staging 生成：定位发行根后用随包 Node 启动 Server CLI。
DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec "$DIR/runtime/node" "$DIR/runtime/server-cli.js" "$@"
`;

const WINDOWS_LAUNCHER = [
  "@echo off",
  'set "DIR=%~dp0.."',
  '"%DIR%\\runtime\\node.exe" "%DIR%\\runtime\\server-cli.js" %*',
  "",
].join("\r\n");

const NODE_REPL_HOST = "node-repl-host";

async function copyDirectoryIfPresent(
  sourceDir: string | undefined,
  targetDir: string,
): Promise<string[]> {
  if (!sourceDir) return [];
  try {
    await access(sourceDir);
  } catch {
    return [];
  }
  const candidates = (await readdir(sourceDir, { withFileTypes: true }))
    // node-repl-host 是 Browser Use / CUA 共用的隐藏运行时，不以 -plugin 结尾。
    .filter((entry) => entry.isDirectory() && (entry.name.endsWith("-plugin") || entry.name === NODE_REPL_HOST))
    .map((entry) => entry.name)
    .filter((name) => name !== "superpowers-plugin")
    .sort();
  // Bug 原因：只按 "-plugin" 后缀识别官方插件，会把 checkout 残留的僵尸目录也算进去。CI 用
  // GIT_CLEAN_FLAGS "-e node_modules/" 跨 job 保留 node_modules，别的分支（例如把 zcode-cua-plugin
  // 改名为 computer-use-plugin 的分支）install 过的插件目录切回来后只剩 node_modules；tracked 文件
  // 全没了，但目录还在。官方插件的 package.json 都是 tracked 文件，以它是否存在判定"该目录属于
  // 当前 checkout"；通过判定的插件仍走下方 fail-closed 校验，不放松对残缺插件的拒绝。
  const names: string[] = [];
  for (const name of candidates) {
    try {
      await access(join(sourceDir, name, "package.json"));
      names.push(name);
    } catch {
      // 无 package.json ⇒ 不是当前 checkout 的 workspace 包，跳过。
    }
  }
  for (const name of names) {
    const stagedDir = join(targetDir, name);
    await copyPackageDir(join(sourceDir, name), stagedDir);
    await assertOfficialPluginRuntime(stagedDir, name);
    if (name === NODE_REPL_HOST) {
      // 隐藏宿主的 plugin.json 不声明 mcpServers，实际入口由 Agent 直接拼接。
      await requireRuntimeFile(stagedDir, "dist/mcp/server.js");
    }
  }
  return names;
}

const PLUGIN_ROOT_PLACEHOLDER_PREFIX = "${ZCODE_PLUGIN_ROOT}/";

/**
 * Bug 原因：legacy prepare-prebuilds.mjs 曾显式构建并断言 android-emulator / ios-simulator /
 * browser-use 的 `dist/mcp/server.js`；切到 stageRelease 后只剩整目录复制，而插件 dist 被
 * gitignore，干净 CI 工作区会把只有 plugin.json 与 skills、却没有 MCP 入口的插件静默打进
 * archive，远端启用插件后 MCP server 启动时才报找不到文件。这里以 plugin.json 声明为事实源做
 * fail-closed 校验：manifest 缺失，或 mcpServers 的 command/args 引用的 `${ZCODE_PLUGIN_ROOT}/...`
 * 文件不在 staged 目录里，staging 直接失败，而不是产出残缺 archive。
 */
async function assertOfficialPluginRuntime(stagedDir: string, name: string): Promise<void> {
  const manifestPath = join(stagedDir, ".zcode-plugin", "plugin.json");
  let manifest: {
    mcpServers?: Record<string, { command?: unknown; args?: unknown } | undefined>;
  };
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8")) as typeof manifest;
  } catch (error) {
    throw new Error(`Official plugin ${name} has no readable manifest: ${manifestPath}`, {
      cause: error,
    });
  }
  const missing: string[] = [];
  for (const server of Object.values(manifest.mcpServers ?? {})) {
    if (!server) continue;
    const references = [server.command, ...(Array.isArray(server.args) ? server.args : [])];
    for (const reference of references) {
      if (typeof reference !== "string" || !reference.startsWith(PLUGIN_ROOT_PLACEHOLDER_PREFIX))
        continue;
      const relativePath = reference.slice(PLUGIN_ROOT_PLACEHOLDER_PREFIX.length);
      try {
        await access(join(stagedDir, ...relativePath.split("/")));
      } catch {
        missing.push(relativePath);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Official plugin ${name} manifest references MCP runtime files missing from the staged package: ${missing.join(", ")} (build the plugin before staging)`,
    );
  }
}

const BUNDLED_SKILL_PACK_TOP_LEVEL_PATHS: readonly string[] = ["README.md", "skills"];

async function copyNativeTools(
  sourceDir: string | undefined,
  targetDir: string,
  target: ServerTarget,
): Promise<string[]> {
  if (!sourceDir) return [];
  try {
    await access(sourceDir);
  } catch {
    return [];
  }
  const ids = target.startsWith("win32-") ? ["ripgrep", "ugrep"] : ["bfs", "ripgrep", "ugrep"];
  const copied: string[] = [];
  for (const id of ids) {
    const source = join(
      sourceDir,
      id,
      id === "ripgrep"
        ? target.startsWith("win32-")
          ? "rg.exe"
          : "rg"
        : id + (target.startsWith("win32-") ? ".exe" : ""),
    );
    try {
      await access(source);
    } catch {
      continue;
    }
    const targetPath = join(targetDir, id, source.split(sep).pop() ?? id);
    await mkdir(dirname(targetPath), { recursive: true });
    await cp(source, targetPath, { dereference: true });
    // 修复：只复制可执行文件会让独立 native-search-tools 组件丢失已准备的声明。
    for (const notice of ["THIRD-PARTY-NOTICES.txt", "SOURCES.json"]) {
      const bytes = await readFile(join(dirname(source), notice));
      if (!bytes.length) throw new Error(`Empty native notice: ${notice}`);
      await writeFile(join(dirname(targetPath), notice), bytes);
    }
    if (!target.startsWith("win32-")) await chmod(targetPath, 0o755);
    copied.push(id);
  }
  return copied;
}

/** 组装 `zcode-server-<os>-<arch>/` 发行目录（spec §7.1）；只做本地组装，不上传、不发布。 */
export async function stageRelease(options: StageOptions): Promise<StagedRelease> {
  for (const [name, value] of Object.entries(options.notices)) {
    if (!value.trim()) throw new Error(`Missing distribution notice: ${name}`);
  }
  const releaseName = `zcode-server-${options.target}`;
  const outputRoot = resolve(options.outputDir);
  const releaseDir = join(outputRoot, releaseName);
  const runtimeDir = join(releaseDir, "runtime");
  await rm(releaseDir, { force: true, recursive: true });
  // staging 是发布目录的重建操作：删除同 target 的旧组件归档，避免上一次构建的
  // hash 仍被误上传到 CDN，导致 catalog 暴露无法与本次 manifest 对齐的组件。
  await rm(join(outputRoot, "components", options.target), {
    force: true,
    recursive: true,
  });
  // 缺件或校验失败时不能在发布目录留下上一代同名整包。
  const windows = options.target.startsWith("win32-");
  const archiveName = `${releaseName}.${windows ? "zip" : "tar.gz"}`;
  const archivePath = options.archive === false ? null : join(outputRoot, archiveName);
  if (archivePath) await rm(archivePath, { force: true });
  await mkdir(join(releaseDir, "bin"), { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  // 每个可独立下载的组件都要带适用声明，并在计算组件哈希前写入。
  await writeFile(join(runtimeDir, "THIRD-PARTY-NOTICES.md"), options.notices.thirdParty);
  await writeFile(join(runtimeDir, "LICENSE.node.txt"), options.notices.node);
  await writeFile(join(runtimeDir, "NODE-SOURCES.json"), options.notices.nodeSource);
  for (const component of ["agent", "official-plugins"]) {
    await mkdir(join(runtimeDir, "licenses", component), { recursive: true });
    await writeFile(
      join(runtimeDir, "licenses", component, "THIRD-PARTY-NOTICES.md"),
      options.notices.thirdParty,
    );
  }

  // 先按相同文件名写入三个入口，再从交付副本扫描，避免读取到正在重建的另一份 dist。
  const bundleSources: string[] = [];
  for (const entryName of ["server-cli.js", "server-core.js", "zcode.cjs"]) {
    const sourcePath = entryName === "zcode.cjs" ? options.agentBundlePath : join(options.distDir, entryName);
    const stagedPath = join(runtimeDir, entryName);
    await cp(sourcePath, stagedPath, { dereference: true });
    const contents = await readFile(stagedPath, "utf8");
    if (!contents.trim()) throw new Error(`Empty Server runtime entry: ${entryName}`);
    bundleSources.push(contents);
  }
  await writeFile(
    join(runtimeDir, "package.json"),
    `${JSON.stringify({ name: releaseName, private: true, type: "module", zcodeCredentialFormat: SERVER_CREDENTIAL_FORMAT }, null, 2)}\n`,
    "utf8",
  );
  // server-cli 直接委派 TUI 时没有启动 Server Core，无法使用 Core 内嵌的配置；
  // 必须按 CLI 的真实入口布局交付伴随文件，并纳入 Agent 组件摘要。
  const providerPath = "runtime/provider/zcode-builtin.json";
  if (options.agentProviderConfigPath) {
    const config = await readFile(options.agentProviderConfigPath);
    if (!config.length) throw new Error(`Empty CLI provider config: ${options.agentProviderConfigPath}`);
    await mkdir(join(runtimeDir, "provider"), { recursive: true });
    await writeFile(join(releaseDir, providerPath), config);
  }
  // 修复原因：dynamic-workflows 已迁出插件，按 -plugin 复制会漏带工作流的必需技能。
  // 随 Agent 组件独立交付并参与内容哈希，不能依赖服务器旧版本的插件缓存。
  for (const file of ["SKILL.md", "patterns.md", "examples.md"]) {
    const skillPath = join(options.bundledSkillsDir, "skills/dynamic-workflows", file);
    try {
      await access(skillPath);
    } catch (cause) {
      throw new Error(`Missing bundled skill required asset: ${skillPath}`, { cause });
    }
  }
  // 插件缓存可能缺包或过期；只复制 Agent 源中的发布资产，避免二次复制覆盖。
  await copyPackageDir(
    options.bundledSkillsDir,
    join(runtimeDir, "packages/bundled-skills"),
    (relativePath) => BUNDLED_SKILL_PACK_TOP_LEVEL_PATHS.includes(relativePath.split(sep)[0] ?? ""),
  );
  const nodeFile = windows ? "node.exe" : "node";
  const nodeTargetPath = join(runtimeDir, nodeFile);
  await cp(options.nodeBinaryPath, nodeTargetPath, { dereference: true });
  await requireRuntimeFile(runtimeDir, nodeFile);
  if (!windows) await chmod(nodeTargetPath, 0o755);

  // 普通模块按产物裸引用收集；运行时拼接的 WASM 子路径必须另由显式资产清单登记。
  const nodeModulesTargetDir = join(runtimeDir, "node_modules");
  const dynamicPackages = await stageContextEngineDependencies(
    options,
    bundleSources,
    nodeModulesTargetDir,
  );
  const referencedPackages = new Set(options.requiredAgentPackages);
  for (const source of bundleSources) {
    for (const name of collectBareModuleSpecifiers(source)) referencedPackages.add(name);
  }
  const rawClosure = await resolveProductionPackageClosure(
    [...referencedPackages],
    options.workspaceNodeModulesDir,
    options.workspacePackageDirs,
  );
  const closure = new Map(
    [...rawClosure].filter(
      ([name]) => !dynamicPackages.includes(name) && isTargetSpecificPackage(name, options.target),
    ),
  );
  // 扫描入口时未知包仍是可选项，但生产清单中的目标原生包即使声明为 optional 也不能缺席。
  for (const name of options.requiredAgentPackages ?? []) {
    if (!closure.has(name)) {
      throw new Error(`Missing Agent runtime package for ${options.target}: ${name}`);
    }
  }
  // TUI 也会引用 web-tree-sitter，不得让传递依赖的整包复制覆盖已校验的白名单。
  for (const [packageName, packageDir] of closure) {
    const targetDir = join(nodeModulesTargetDir, ...packageName.split("/"));
    await mkdir(dirname(targetDir), { recursive: true });
    if (packageName === "node-pty") {
      await copyPackageDir(packageDir, targetDir, (relativePath) =>
        isNodePtyRuntimePath(relativePath, options.target),
      );
    } else if (packageName === "unsafe-pointer") {
      // 原生加载器会优先探测本机 build；只交付目标 prebuild，Linux 随官方 Node 使用 glibc。
      const { unsafePointerNativePath } = await loadTerminalRuntimeAssets();
      const native = unsafePointerNativePath(options.target);
      await copyPackageDir(packageDir, targetDir, (relativePath) => {
        const file = relativePath.split(sep).join("/");
        return native === file || native.startsWith(`${file}/`) ||
          /^(?:index\.(?:js|mjs|d\.ts)|package\.json|(?:LICENSE|NOTICE|COPYING)(?:[._-][^/]*)?)$/iu.test(file);
      });
    } else {
      // Agent 的外置依赖存在 peer 版本并存（例如 ajv6 + ajv8）。只为已知 peer
      // 冲突包保留 nested node_modules，避免把 pnpm 的整棵开发依赖树复制进发行包。
      await copyPackageDir(
        packageDir,
        targetDir,
        undefined,
        packageName === "ajv-formats" || packageName === "ajv-keywords",
      );
      if (packageName === "koffi") await pruneKoffiRuntime(packageDir, targetDir, options.target);
    }
  }

  const shipsTui = options.requiredAgentPackages?.includes("@zcode/tui");
  if (shipsTui) {
    const { verifyTuiRuntimeAssets } = await loadTerminalRuntimeAssets();
    await verifyTuiRuntimeAssets(options.target, (file) => join(runtimeDir, file));
  }
  // 把实际启动的 TUI 也纳入入口解析校验，缺 dist 或更近的影子包必须在封装前暴露。
  if (dynamicPackages.length > 0) {
    await verifyStagedContextEngineDependencies(nodeModulesTargetDir, [
      join(runtimeDir, "server-cli.js"),
      join(runtimeDir, "server-core.js"),
      join(runtimeDir, "zcode.cjs"),
      ...(shipsTui ? [join(nodeModulesTargetDir, "@zcode/tui/dist/index.js")] : []),
    ]);
  }

  if (closure.has("node-pty")) {
    await ensureNodePtyPrebuild(options, nodeModulesTargetDir);
  }

  const tools = await copyNativeTools(
    options.nativeToolsDir,
    join(runtimeDir, "tools"),
    options.target,
  );
  if (options.target.startsWith("win32-")) {
    if (!options.nativeToolsDir)
      throw new Error("Windows release requires runtime Job host assets");
    const targetDir = join(runtimeDir, "tools/runtime-host");
    await mkdir(targetDir, { recursive: true });
    await cp(
      join(options.nativeToolsDir, "runtime-host/zcode-runtime-host.exe"),
      join(targetDir, "zcode-runtime-host.exe"),
    );
  }
  const pluginDirectories = await copyDirectoryIfPresent(
    options.officialPluginsDir,
    join(runtimeDir, "packages"),
  );
  if (options.requireNodeReplHost && !pluginDirectories.includes(NODE_REPL_HOST)) {
    throw new Error(`Missing official runtime package: ${NODE_REPL_HOST}`);
  }
  // 物理目录参与组件摘要；只有可见插件才向 manifest 发布插件 ID。
  const plugins = pluginDirectories
    .filter((name) => name !== NODE_REPL_HOST)
    .map((name) => name.replace(/-plugin$/u, ""));

  const launcherPath = join(
    releaseDir,
    "bin",
    options.target.startsWith("win32-") ? "zcode.cmd" : "zcode",
  );
  await writeFile(launcherPath, POSIX_LAUNCHER, "utf8");
  if (options.target.startsWith("win32-")) {
    await writeFile(launcherPath, WINDOWS_LAUNCHER, "utf8");
  } else {
    await chmod(launcherPath, 0o755);
  }

  const componentSpecs = [
    {
      id: "node-runtime",
      paths: [
        options.target.startsWith("win32-") ? "runtime/node.exe" : "runtime/node",
        "runtime/LICENSE.node.txt",
        "runtime/NODE-SOURCES.json",
      ],
    },
    {
      id: "server-runtime",
      paths: [
        "runtime/server-cli.js",
        "runtime/server-core.js",
        "runtime/package.json",
        "runtime/node_modules",
        "runtime/THIRD-PARTY-NOTICES.md",
        ...(options.target.startsWith("win32-") ? ["runtime/tools/runtime-host"] : []),
      ],
    },
    {
      id: "agent-runtime",
      paths: [
        "runtime/zcode.cjs",
        ...(options.agentProviderConfigPath ? [providerPath] : []),
        "runtime/packages/bundled-skills",
        "runtime/licenses/agent",
      ],
    },
    ...(pluginDirectories.length > 0
      ? [
          {
            id: "official-plugins",
            paths: [
              ...pluginDirectories.map((name) => `runtime/packages/${name}`),
              "runtime/licenses/official-plugins",
            ],
          },
        ]
      : []),
    ...(tools.length > 0
      ? [{ id: "native-search-tools", paths: tools.map((id) => `runtime/tools/${id}`) }]
      : []),
  ];
  const componentMeta: Array<{
    id: string;
    sha256: string;
    paths: string[];
    sizeBytes: number;
    archivePath?: string;
  }> = [];
  const componentArchivePaths: string[] = [];
  for (const component of componentSpecs) {
    const info = await hashPaths(releaseDir, component.paths, options.target);
    componentMeta.push({ ...component, ...info });
  }
  const manifest = createRuntimeManifest(options.target, options.appVersion, {
    tools,
    plugins,
    components: componentMeta,
  });
  // SSH 开发验证只安装整包；独立组件归档会重复哈希、复制和压缩同一批内容。
  // 仅跳过归档生成，保留上方组件身份计算和完整资源校验；默认发布链仍生成组件包。
  if (options.componentArchives !== false) {
    for (const component of componentMeta) {
      const archive = await createComponentArchive(
        releaseDir,
        outputRoot,
        options.target,
        component.id,
        component.paths,
        component.sha256,
      );
      component.archivePath = relative(outputRoot, archive.archivePath).split(sep).join("/");
      componentArchivePaths.push(archive.archivePath);
    }
  }
  await writeFile(
    join(releaseDir, "manifest.json"),
    `${JSON.stringify({ ...manifest, components: componentMeta }, null, 2)}\n`,
    "utf8",
  );

  if (archivePath) {
    // 归档成功前不占用正式文件名，避免收集器拿到中断写入的残包。
    const staging = await mkdtemp(join(outputRoot, `.${releaseName}-`));
    try {
      const temporary = join(staging, archiveName);
      if (windows) await runPackagingCommand("zip", ["-qr", temporary, releaseName], outputRoot);
      else await runPackagingCommand("tar", ["-czf", temporary, releaseName], outputRoot);
      await rename(temporary, archivePath);
    } finally {
      await rm(staging, { force: true, recursive: true });
    }
  }

  return {
    releaseDir,
    archivePath,
    componentArchivePaths,
    packagedDependencies: [...closure.keys(), ...dynamicPackages].sort(),
  };
}
