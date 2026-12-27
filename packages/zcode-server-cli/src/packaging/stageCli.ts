import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVER_RUNTIME_NODE_VERSION } from "../contracts.js";
import {
  currentServerTarget,
  supportedServerTargets,
  type ServerTarget,
} from "../runtime/manifest.js";
import { stageRelease } from "./stage.js";
import { resolveNodeDistBase } from "./nodeDistMirror.js";
import { resolveHostTarCommand } from "./tarCommand.js";

const log = (...args: unknown[]): void => console.log("[stage]", ...args);

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function findRepoRoot(startDir: string): Promise<string> {
  let current = resolve(startDir);
  while (true) {
    if (await pathExists(join(current, "pnpm-workspace.yaml"))) return current;
    const parent = dirname(current);
    if (parent === current)
      throw new Error("Unable to locate workspace root (pnpm-workspace.yaml)");
    current = parent;
  }
}

async function runCommand(command: string, args: readonly string[], cwd: string): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], { cwd, stdio: ["ignore", "inherit", "inherit"] });
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else
        rejectPromise(new Error(`${command} ${args.join(" ")} exited with code ${code ?? "null"}`));
    });
  });
}

async function downloadFile(url: string, destinationPath: string): Promise<void> {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed: HTTP ${response.status} (${url})`);
  }
  // DOM fetch 的 ReadableStream 与 node:stream/web 的同名类型在 @types/node 下不兼容，
  // 这里做一次显式桥接；运行时对象本身就是 Node 的 web stream。
  const body = response.body as unknown as NodeWebReadableStream<Uint8Array>;
  await pipeline(Readable.fromWeb(body), createWriteStream(destinationPath, { flags: "w" }));
}

/**
 * 准备目标平台的 Node 二进制（固定 v22.16.0）。查找顺序：
 * 1. 现有远端资产链的 mock-cdn 缓存（避免重复下载）；
 * 2. 本包自有缓存；
 * 3. 从 Node dist 镜像取目标二进制（Windows）或解包 bin/node（macOS、Linux），再写入自有缓存。
 */
async function ensureNodeBinary(repoRoot: string, target: ServerTarget): Promise<string> {
  const mockCdnReleasesDir = join(repoRoot, "packages/desktop/mock-cdn/releases");
  if (await pathExists(mockCdnReleasesDir)) {
    for (const entry of (await readdir(mockCdnReleasesDir)).sort().reverse()) {
      for (const binaryName of target.startsWith("win32-") ? ["node.exe", "node"] : ["node"]) {
        const candidate = join(mockCdnReleasesDir, entry, "node", target, binaryName);
        if (await pathExists(candidate)) {
          log(`reuse mock-cdn node runtime: ${candidate}`);
          return candidate;
        }
      }
    }
  }

  const nodeVersion = `v${SERVER_RUNTIME_NODE_VERSION}`;
  const isWindows = target.startsWith("win32-");
  const nodeTarget = isWindows ? target.replace(/^win32-/u, "win-") : target;
  const cacheDir = join(
    repoRoot,
    "node_modules/.cache/zcode-server-cli",
    `node-${nodeVersion}-${target}`,
  );
  const cachedBinaryPath = join(cacheDir, isWindows ? "node.exe" : "node");
  if (await pathExists(cachedBinaryPath)) {
    log(`reuse cached node runtime: ${cachedBinaryPath}`);
    return cachedBinaryPath;
  }

  // 与 SEA 共用 Node dist 的目标命名，仍只从本包配置的镜像取文件。macOS 没有
  // linux 的 tar.xz；GNU tar 也无法解 Windows zip，直接取官方 win-<arch>/node.exe。
  const { nodeReleaseArtifact } = (await import(
    pathToFileURL(join(repoRoot, "apps/zcode-cli/packages/cli/scripts/sea-targets.mjs")).href
  )) as { nodeReleaseArtifact(target: string, version: string): string };
  const artifact = nodeReleaseArtifact(nodeTarget, SERVER_RUNTIME_NODE_VERSION);
  const url = `${resolveNodeDistBase()}/${nodeVersion}/${artifact}`;
  log(`download node runtime: ${url}`);
  await mkdir(cacheDir, { recursive: true });
  // 只发布已下载、已解出的完整文件；中断的任务不能污染后续目标的缓存命中。
  const tempDir = await mkdtemp(join(cacheDir, ".node-"));
  try {
    const binary = join(tempDir, isWindows ? "node.exe" : "node");
    if (isWindows) {
      await downloadFile(url, binary);
    } else {
      const archivePath = join(tempDir, artifact);
      await downloadFile(url, archivePath);
      await runCommand(
        resolveHostTarCommand(),
        ["-xf", archivePath, "--strip-components=2", "-C", tempDir, `node-${nodeVersion}-${nodeTarget}/bin/node`],
        repoRoot,
      );
      await chmod(binary, 0o755);
    }
    const info = await stat(binary);
    if (!info.isFile() || !info.size) throw new Error(`Empty Node runtime for ${target}`);
    await rename(binary, cachedBinaryPath);
    return cachedBinaryPath;
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

async function ensureAgentBundle(repoRoot: string, skipBuild: boolean): Promise<string> {
  const bundlePath = join(repoRoot, "apps/zcode-cli/packages/cli/dist/zcode.cjs");
  if (skipBuild) {
    if (await pathExists(bundlePath)) return bundlePath;
    throw new Error(`Agent bundle missing: ${bundlePath} (remove --skip-agent-build to build it)`);
  }
  // Bug 原因：第一目标过去只按 bundle 是否存在决定构建，bootstrap 会把上一代 dist
  // 复制进所有平台 archive。只有本轮第一目标真实构建后，后续目标才允许 skipBuild 复用。
  log("building current agent bundle via scripts/build-desktop-agent-cli.mjs");
  await runCommand(
    process.execPath,
    [join(repoRoot, "scripts/build-desktop-agent-cli.mjs")],
    repoRoot,
  );
  if (!(await pathExists(bundlePath))) {
    throw new Error(`Agent bundle still missing after build: ${bundlePath}`);
  }
  return bundlePath;
}

async function resolveNativeToolsDir(repoRoot: string, target: ServerTarget): Promise<string> {
  // 修复：此前按“文件存在”复用 mock-cdn/releases/*/tools 或 bundled-tools。远端 macOS 资源固定为 rg13，
  // 会被当成独立 Server 发行包的 rg14 复用；这些目录也可能缺少工具许可声明。现在统一交给
  // prepare-native-search-tools.mjs 按目标 release plan 准备到 server-cli 自有缓存：内网依赖源已配置时下载，
  // 未配置时解包仓库归档；缓存命中同样要通过版本、摘要与架构校验，并刷新同目录声明。
  const [platform, arch] = target.split("-");
  const cacheDir = join(repoRoot, "node_modules/.cache/zcode-server-cli", "tools", target);
  log(`prepare native search target assets: ${target}`);
  await runCommand(
    process.execPath,
    [
      join(repoRoot, "scripts/prepare-native-search-tools.mjs"),
      `--platform=${platform}`,
      `--arch=${arch}`,
      `--output-dir=${cacheDir}`,
    ],
    repoRoot,
  );
  if (platform === "win32") {
    await runCommand(
      process.execPath,
      [
        join(repoRoot, "scripts/build-windows-runtime-host.mjs"),
        `--arch=${arch}`,
        `--output-dir=${join(cacheDir, "runtime-host")}`,
      ],
      repoRoot,
    );
  }
  if (!(await pathExists(cacheDir)))
    throw new Error(`Native search tools preparation produced no directory for ${target}`);
  return cacheDir;
}

async function resolveWorkspacePackageDirs(repoRoot: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const root of [join(repoRoot, "apps/zcode-cli/packages"), join(repoRoot, "packages")]) {
    if (!(await pathExists(root))) continue;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const packageJsonPath = join(root, entry.name, "package.json");
      if (!(await pathExists(packageJsonPath))) continue;
      try {
        const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
          name?: string;
        };
        if (packageJson.name) map.set(packageJson.name, join(root, entry.name));
      } catch {
        // 非 package 目录不影响其它 workspace 包 staging。
      }
    }
  }
  return map;
}

function parseTarget(argv: readonly string[]): ServerTarget {
  const index = argv.indexOf("--target");
  if (index < 0) return currentServerTarget();
  const value = argv[index + 1];
  if (!value || !supportedServerTargets.includes(value as ServerTarget)) {
    throw new Error(
      `Invalid --target: ${value ?? "<missing>"} (supported: ${supportedServerTargets.join(", ")})`,
    );
  }
  return value as ServerTarget;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const repoRoot = await findRepoRoot(packageRoot);
  const target = parseTarget(argv);
  // 构建只读取并附带已有声明，校验由显式 licenses 命令负责；运行时 server 不依赖仓库脚本。
  const { readThirdPartyNotices, readNodeNotices } = (await import(
    pathToFileURL(join(repoRoot, "scripts/third-party-notices.mjs")).href
  )) as {
    readThirdPartyNotices: (root: string) => Promise<Buffer>;
    readNodeNotices: (version: string, root: string) => Promise<{ source: unknown; bytes: Buffer }>;
  };
  const [thirdParty, nodeNotice] = await Promise.all([
    readThirdPartyNotices(repoRoot),
    readNodeNotices(SERVER_RUNTIME_NODE_VERSION, repoRoot),
  ]);

  const distDir = join(packageRoot, "dist");
  if (!(await pathExists(join(distDir, "server-cli.js")))) {
    throw new Error(
      `Missing tsup output in ${distDir}; run pnpm --filter @zcode/server-cli build first`,
    );
  }

  const appVersion = (
    JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { version: string }
  ).version;
  const [agentBundlePath, nodeBinaryPath] = await Promise.all([
    ensureAgentBundle(repoRoot, argv.includes("--skip-agent-build")),
    ensureNodeBinary(repoRoot, target),
  ]);
  // Desktop Agent 不构建外置的 TUI；server-cli 无参数时却会直接委派该入口。
  // 即使复用刚由桌面构建的 zcode.cjs，也不能依赖仓库里碰巧残留的 TUI dist。
  await runCommand(
    process.execPath,
    [join(repoRoot, "apps/zcode-cli/packages/tui/scripts/build.mjs")],
    repoRoot,
  );
  // Agent 入口已把这些包外置；不能把扫描不到的动态 import 当成无需部署的可选依赖。
  const { resolveBuildExternal } = (await import(
    pathToFileURL(join(repoRoot, "apps/zcode-cli/packages/cli/scripts/build.mjs")).href
  )) as { resolveBuildExternal(): string[] };
  const { keyringPlatformPackage } = (await import(
    pathToFileURL(join(repoRoot, "scripts/stage-credential-keyring.mjs")).href
  )) as { keyringPlatformPackage(platform: ServerTarget): string };
  const [nativeToolsDir, officialPluginsDir, workspacePackageDirs] = await Promise.all([
    resolveNativeToolsDir(repoRoot, target),
    Promise.resolve(join(repoRoot, "apps/zcode-cli/packages")),
    resolveWorkspacePackageDirs(repoRoot),
  ]);

  const staged = await stageRelease({
    target,
    appVersion,
    distDir,
    agentBundlePath,
    agentProviderConfigPath: join(dirname(agentBundlePath), "provider/zcode-builtin.json"),
    requireContextEngineAssets: true,
    requireNodeReplHost: true,
    requiredAgentPackages: [
      ...resolveBuildExternal(),
      // 终端按需 import，Node 22 的 OpenTUI 又动态加载 optional 的指针绑定。
      "node-pty",
      "unsafe-pointer",
      keyringPlatformPackage(target),
      `@mbears/opentui-core-${target}`,
    ],
    bundledSkillsDir: join(repoRoot, "apps/zcode-cli/packages/bundled-skills"),
    nodeBinaryPath,
    notices: {
      thirdParty: thirdParty.toString("utf8"),
      node: nodeNotice.bytes.toString("utf8"),
      nodeSource: JSON.stringify(nodeNotice.source, null, 2) + "\n",
    },
    workspaceNodeModulesDir: join(repoRoot, "node_modules"),
    workspacePackageDirs,
    nativeToolsDir,
    officialPluginsDir,
    outputDir: join(packageRoot, "dist-release"),
    archive: !argv.includes("--no-archive"),
    componentArchives: !argv.includes("--skip-component-archives"),
  });

  log(`release dir: ${staged.releaseDir}`);
  if (staged.archivePath) log(`archive: ${staged.archivePath}`);
  log(`packaged dependencies: ${staged.packagedDependencies.join(", ")}`);
}

await main();
