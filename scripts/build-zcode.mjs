#!/usr/bin/env node
import { loadEndpointEnv } from "./load-endpoint-env.mjs";
import { runCommand } from "./spawn-command.mjs";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

import { stageBundledSkillPack } from "../apps/zcode-cli/packages/cli/scripts/sea-bundled-skill-assets.mjs";
import { supportedTargets } from "../apps/zcode-cli/packages/cli/scripts/sea-targets.mjs";
import { stageCredentialKeyring } from "./stage-credential-keyring.mjs";
import {
  copyRuntimeNodeModules,
  patchNodePtyPrebuilds,
  stageTuiRuntime,
} from "./zcode-distribution/assets.mjs";
import { stageContextEngineAssets, verifyContextEngineAssets } from "./context-engine-assets.mjs";
import { installScriptSource } from "./zcode-distribution/installer.mjs";

const root = resolve(import.meta.dirname, "..");
const defaultOutDir = resolve(root, "dist", "zcode");
const defaultBaseUrl = (await loadEndpointEnv()).ZCODE_DIST_BASE_URL?.trim() || "";
const packageDirName = "zcode";
const usage = `Usage:
  pnpm build:zcode
  node scripts/build-zcode.mjs --skip-build
  node scripts/build-zcode.mjs --version 3.3.3-dev.1
  node scripts/build-zcode.mjs --out-dir dist/zcode
  node scripts/build-zcode.mjs --base-url http://host/zcode/deps/zcode/

Options:
  --skip-build        Reuse existing web/server/agent build outputs.
  --version <text>    Release version. Defaults to root package.json version.
  --out-dir <path>    Output directory. Defaults to dist/zcode.
  --base-url <url>    Default install.sh download base URL.
  --help, -h          Show this help.
`;

function readArgValue(argv, arg, index) {
  if (arg.includes("=")) {
    return {
      nextIndex: index,
      value: arg.slice(arg.indexOf("=") + 1),
    };
  }
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${arg}`);
  }
  return {
    nextIndex: index + 1,
    value,
  };
}

function parseArgs(argv) {
  const options = {
    baseUrl: defaultBaseUrl,
    help: false,
    outDir: defaultOutDir,
    skipBuild: false,
    version: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--skip-build") {
      options.skipBuild = true;
      continue;
    }
    if (arg === "--version" || arg.startsWith("--version=")) {
      const { nextIndex, value } = readArgValue(argv, arg, index);
      options.version = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--out-dir" || arg.startsWith("--out-dir=")) {
      const { nextIndex, value } = readArgValue(argv, arg, index);
      options.outDir = resolve(root, value);
      index = nextIndex;
      continue;
    }
    if (arg === "--base-url" || arg.startsWith("--base-url=")) {
      const { nextIndex, value } = readArgValue(argv, arg, index);
      options.baseUrl = value.endsWith("/") ? value : `${value}/`;
      index = nextIndex;
      continue;
    }
    throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
  }

  return options;
}

function commandText(command, args) {
  return [command, ...args].join(" ");
}

function run(command, args, options = {}) {
  console.log(`[zcode] ${commandText(command, args)}`);
  // 使用仓库统一的 Windows pnpm shim；被信号中断时同样不能继续封装半成品。
  const result = runCommand(command, args, { cwd: root, ...options });
  if (result.status !== 0) {
    throw new Error(`${commandText(command, args)} failed`);
  }
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function sha256File(file) {
  const hash = createHash("sha256");
  hash.update(await readFile(file));
  return hash.digest("hex");
}

async function assertFile(file, label) {
  const fileStat = await stat(file).catch(() => null);
  if (!fileStat?.isFile()) {
    throw new Error(`Missing ${label}: ${file}`);
  }
}

async function assertDirectory(directory, label) {
  const directoryStat = await stat(directory).catch(() => null);
  if (!directoryStat?.isDirectory()) {
    throw new Error(`Missing ${label}: ${directory}`);
  }
}

function toKeyringPlatformTarget(target) {
  return target.startsWith("win-") ? target.replace(/^win-/u, "win32-") : target;
}

async function stageStandaloneKeyring(packageRoot) {
  // CLI build 明确 externalize @napi-rs/keyring；TUI 闭包只带 wrapper，不会替它补齐
  // optional 的原生包。独立 tarball 不带目标平台标签，六个 SEA/运行目标都要保留，
  // 否则 tarball 换到另一台受支持的系统后，凭据初始化才会在动态 import 处崩溃。
  // CLI 声明 wrapper，wrapper 再声明各平台的 optional 原生依赖。按这条依赖链解析，
  // 否则只有 hoist 到仓库根的安装布局能找到原生文件。
  const fromCli = createRequire(resolve(root, "apps/zcode-cli/packages/cli/package.json"));
  const sourceRoot = dirname(fromCli.resolve("@napi-rs/keyring/package.json"));
  for (const target of supportedTargets) {
    await stageCredentialKeyring({
      sourceRoot,
      targetRoot: packageRoot,
      platformKey: toKeyringPlatformTarget(target),
    });
  }
}

async function buildOutputs(skipBuild) {
  if (skipBuild) {
    console.log("[zcode] skipping build; reusing existing outputs");
    return;
  }

  // tarball 复用 SEA 的 TUI 闭包，二者都要先产出 shared/dist；只构建 CLI 依赖不会编译该包。
  run("pnpm", ["run", "build:sea:prepare"]);
  await rm(resolve(root, "packages", "server", "dist"), {
    force: true,
    recursive: true,
  });
  run("pnpm", ["--filter", "@zcode/server", "build"]);
  run("pnpm", ["--filter", "@zcode/web", "build"]);
}

async function stageZCodePackage({ packageRoot, version }) {
  const webDist = resolve(root, "packages", "web", "dist");
  const serverDist = resolve(root, "packages", "server", "dist");
  const agentBundle = resolve(root, "apps", "zcode-cli", "packages", "cli", "dist", "zcode.cjs");
  const agentProvider = resolve(root, "apps/zcode-cli/packages/cli/dist/provider");

  await assertDirectory(webDist, "web dist");
  await assertDirectory(serverDist, "server dist");
  await assertFile(resolve(serverDist, "entry-http.js"), "server HTTP entry");
  await assertFile(agentBundle, "agent app-server bundle");
  await assertFile(resolve(agentProvider, "zcode-builtin.json"), "Agent provider config");

  await rm(packageRoot, {
    force: true,
    recursive: true,
  });
  await mkdir(packageRoot, {
    recursive: true,
  });

  await cp(webDist, resolve(packageRoot, "web"), {
    recursive: true,
  });
  await cp(serverDist, resolve(packageRoot, "server"), {
    recursive: true,
  });
  await mkdir(resolve(packageRoot, "agent"), {
    recursive: true,
  });
  await cp(agentBundle, resolve(packageRoot, "agent", "zcode.cjs"));
  // TUI 入口通过真正的 CLI 路径定位伴随配置；只复制 JS 会在仓库外启动失败。
  await cp(agentProvider, resolve(packageRoot, "agent/provider"), { recursive: true });
  await stageBundledSkillPack({
    root: dirname(agentBundle),
    outputDirectory: resolve(packageRoot, "agent"),
  });
  await cp(
    resolve(root, "apps/zcode-cli/packages/cli/dist/THIRD-PARTY-NOTICES.md"),
    resolve(packageRoot, "agent/THIRD-PARTY-NOTICES.md"),
  );
  await chmod(resolve(packageRoot, "agent", "zcode.cjs"), 0o755);

  await stageTuiRuntime(packageRoot);
  await copyRuntimeNodeModules(packageRoot);
  await stageStandaloneKeyring(packageRoot);
  // server/ 与 agent/ 共用上级 node_modules，动态 grammar 不在普通依赖闭包里。
  await stageContextEngineAssets({
    contextEngineRoot: resolve(root, "packages/context-engine"),
    nodeModulesDir: resolve(packageRoot, "node_modules"),
  });
  // 远端 server 与 Agent 都必须从发布布局命中同一份字节；不能只校验 node_modules
  // 目录存在，否则入口附近若出现另一份依赖会把实际解析路径悄悄带偏。
  for (const entryFile of [
    resolve(packageRoot, "server/entry-http.js"),
    resolve(packageRoot, "agent/zcode.cjs"),
    resolve(packageRoot, "agent/node_modules/@zcode/tui/dist/index.js"),
  ]) {
    await verifyContextEngineAssets(resolve(packageRoot, "node_modules"), { entryFile });
  }
  await patchNodePtyPrebuilds(packageRoot);

  await mkdir(resolve(packageRoot, "bin"), {
    recursive: true,
  });
  const runner = resolve(packageRoot, "bin", "zcode.mjs");
  await cp(resolve(root, "scripts/zcode-distribution/runner.mjs"), runner);
  await chmod(runner, 0o755);

  await writeFile(
    resolve(packageRoot, "package.json"),
    JSON.stringify(
      {
        name: "zcode-runtime",
        private: true,
        type: "module",
        version,
      },
      null,
      2,
    ),
  );
}

async function createTarball({ packageParent, releaseDir, tarballName }) {
  await mkdir(releaseDir, {
    recursive: true,
  });
  const tarball = resolve(releaseDir, tarballName);
  await rm(tarball, {
    force: true,
  });
  run("tar", ["-czf", tarball, "-C", packageParent, packageDirName]);
  return tarball;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.help && !options.baseUrl)
    throw new Error("Configure ZCODE_DIST_BASE_URL in .env or pass --base-url");
  if (options.help) {
    console.log(usage);
    return;
  }

  const rootPackageJson = await readJson(resolve(root, "package.json"));
  const version = options.version ?? rootPackageJson.version;
  if (!version || typeof version !== "string") {
    throw new Error("Unable to resolve ZCode version.");
  }

  await buildOutputs(options.skipBuild);

  const outDir = options.outDir;
  const workDir = resolve(outDir, ".work");
  const packageParent = workDir;
  const packageRoot = resolve(packageParent, packageDirName);
  const releaseDir = resolve(outDir, "releases", version);
  const tarballName = `${packageDirName}-${version}.tar.gz`;

  await rm(workDir, {
    force: true,
    recursive: true,
  });

  try {
    await stageZCodePackage({
      packageRoot,
      version,
    });
    const tarball = await createTarball({
      packageParent,
      releaseDir,
      tarballName,
    });
    const sha256 = await sha256File(tarball);
    await writeFile(resolve(releaseDir, "sha256.txt"), `${sha256}  ${tarballName}\n`);

    await writeFile(
      resolve(outDir, "latest.json"),
      JSON.stringify(
        {
          baseUrl: options.baseUrl,
          createdAt: new Date().toISOString(),
          name: "zcode",
          sha256,
          tarball: tarballName,
          version,
        },
        null,
        2,
      ),
    );
    const installScript = resolve(outDir, "install.sh");
    await writeFile(installScript, installScriptSource(options.baseUrl));
    await chmod(installScript, 0o755);

    console.log(`[zcode] release directory: ${outDir}`);
    console.log(`[zcode] tarball: ${tarball}`);
    console.log(`[zcode] sha256: ${sha256}`);
  } finally {
    // .work 只是一轮构建的暂存区；成功和失败都必须清掉，重试不能消费半套资产。
    await rm(workDir, {
      force: true,
      recursive: true,
    });
  }
}

await main();
