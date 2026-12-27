import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import enginePackage from "../packages/context-engine/package.json" with { type: "json" };

const WEB_TREE_SITTER_PACKAGE = "web-tree-sitter";
const VSCODE_TREE_SITTER_PACKAGE = "@vscode/tree-sitter-wasm";
export const CONTEXT_ENGINE_VENDORED_WASM_PACKAGE = "@zcode/context-engine-wasm";

// 这张表是发行资产的唯一清单。哈希只针对真正会被动态加载的 WASM；JS 运行时
// 由对应 npm 包提供，复制后仍会做存在性/非空校验。C 刻意复用 C++ grammar，不能
// 因为 LANGUAGE_REGISTRY 有 18 种语言就复制 18 份文件。
const vscodeGrammarSha256ByFile = Object.freeze({
  "tree-sitter-typescript.wasm": "778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d",
  "tree-sitter-tsx.wasm": "79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8",
  "tree-sitter-javascript.wasm": "5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240",
  "tree-sitter-python.wasm": "16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47",
  "tree-sitter-go.wasm": "9504573f352b20be7f2f1911754d710622aedc15afff16d5ed8fb5645681aee7",
  "tree-sitter-rust.wasm": "0dac14947cb04d94466e3df659f80a4e264c216a60b3eda175eae4cf12ed7a8d",
  "tree-sitter-java.wasm": "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4",
  "tree-sitter-c-sharp.wasm": "d12d85996c25957b4c1b71e26db2d7cc8a294997b60642e9c2a3b031b2c66dd3",
  "tree-sitter-cpp.wasm": "77a65bd42f43c2dcd69af40c12a6c32d6ed81d360c025e9feb28911f8339fd69",
  "tree-sitter-php.wasm": "d4df6a6ff08c87c3ec4f9cbb785fe09998a0cb570e03f57d7b19b3acfb146aa7",
  "tree-sitter-ruby.wasm": "09a96427d7c72f0613ed470cd9812223fc4a91d6a9c025c0235cc6bd59ff96f4",
  "tree-sitter-bash.wasm": "a14e9ed880b2c3f16cd00c796c38d237a3e9b028bdec5b4315c76976e67b01ca",
});

const vendoredGrammarSha256ByFile = Object.freeze({
  "tree-sitter-dart.wasm": "7f5364e4256cf7e55efd01dd52421ef2663caa8061b82659b7e4bf61064545ec",
  "tree-sitter-kotlin.wasm": "b5cb00c8d06ed0f10f1dbe497205b437809d7e87db1f638721a8cfb30e044449",
  "tree-sitter-swift.wasm": "41c4fdb2249a3aa6d87eed0d383081ff09725c2248b4977043a43825980ffcc7",
  "tree-sitter-scala.wasm": "160cfbb8ff7220886e99ed9699abceb6d837b4cd28993b9282c7f445a0554abd",
  "tree-sitter-lua.wasm": "75ef809136d610068c5b2135741d89f5df62690a3d55169203351cb7cc85727d",
});

const runtimeWasmSha256ByPackage = Object.freeze({
  [WEB_TREE_SITTER_PACKAGE]: Object.freeze({
    "tree-sitter.wasm": "f38dcc4b43b818f9a0785bc1c6d5611a75ac4cdd428ff3f02757c34ca4e46d7f",
  }),
  [VSCODE_TREE_SITTER_PACKAGE]: Object.freeze({
    "wasm/tree-sitter.wasm": "3a31af706ffdf4a7116b064cdd4988df6791823298615009fc5b6bccbd42909b",
    ...Object.fromEntries(
      Object.entries(vscodeGrammarSha256ByFile).map(([fileName, sha256]) => [
        `wasm/${fileName}`,
        sha256,
      ]),
    ),
  }),
  [CONTEXT_ENGINE_VENDORED_WASM_PACKAGE]: vendoredGrammarSha256ByFile,
});

export const CONTEXT_ENGINE_GRAMMAR_WASM_FILES = Object.freeze([
  ...Object.keys(vscodeGrammarSha256ByFile),
]);
export const CONTEXT_ENGINE_VENDORED_WASM_FILES = Object.freeze([
  ...Object.keys(vendoredGrammarSha256ByFile),
]);

// 包路径与摘要不可分开维护：新增 WASM 必须先给出来源和摘要，再由它派生各发行入口的白名单。
// 两个 npm 包都有 tree-sitter.wasm，Node 仍保留各包入口及配套文件；SEA 的同名键只取 web 运行时。
const runtimeSupportFiles = {
  [WEB_TREE_SITTER_PACKAGE]: ["package.json", "LICENSE", "tree-sitter.js", "tree-sitter.cjs"],
  [VSCODE_TREE_SITTER_PACKAGE]: ["package.json", "LICENSE", "wasm/tree-sitter.js"],
  [CONTEXT_ENGINE_VENDORED_WASM_PACKAGE]: ["package.json"],
};
export const CONTEXT_ENGINE_RUNTIME_FILES = Object.freeze(
  Object.fromEntries(
    Object.entries(runtimeWasmSha256ByPackage).map(([name, hashes]) => [
      name,
      Object.freeze([...runtimeSupportFiles[name], ...Object.keys(hashes)]),
    ]),
  ),
);

async function readPackageManifest(packageJsonPath) {
  try {
    return JSON.parse(await readFile(packageJsonPath, "utf8"));
  } catch (error) {
    throw new Error(`[context-engine] unable to read package manifest: ${packageJsonPath}`, {
      cause: error,
    });
  }
}

async function readLanguageRegistry(contextEngineRoot) {
  // Node 24 的 type stripping 允许构建脚本直接读取无依赖的 TS 注册表；这样不会
  // 维护第二份语言清单，也不会误读上一次构建遗留的 dist/languages.js。
  const modulePath = join(contextEngineRoot, "src/languages.ts");
  const languageModule = await import(pathToFileURL(modulePath).href);
  const registry = languageModule.LANGUAGE_REGISTRY;
  if (!Array.isArray(registry)) {
    throw new Error(`[context-engine] LANGUAGE_REGISTRY is missing or invalid: ${modulePath}`);
  }
  return registry;
}

async function assertRegistryMatchesManifest(contextEngineRoot) {
  const registry = await readLanguageRegistry(contextEngineRoot);
  const declared = [...CONTEXT_ENGINE_GRAMMAR_WASM_FILES, ...CONTEXT_ENGINE_VENDORED_WASM_FILES];
  const remaining = new Set(declared);
  const ids = new Set();
  const problems = [];
  if (remaining.size !== declared.length) problems.push("duplicate grammar across source packages");
  for (const definition of registry) {
    const { id, tier, grammarWasmFile: file } = definition ?? {};
    // 不能只比对文件名并集：来源错位、同名覆盖和漏掉 C 别名都不会改变并集。
    const source = tier === 3 ? vendoredGrammarSha256ByFile : vscodeGrammarSha256ByFile;
    if (typeof id !== "string" || !id || ids.has(id)) problems.push(`invalid id=${id}`);
    ids.add(id);
    if (
      ![1, 2, 3].includes(tier) ||
      typeof file !== "string" ||
      !/^tree-sitter-[a-z0-9-]+\.wasm$/u.test(file) ||
      !Object.hasOwn(source, file)
    ) {
      problems.push(`${id}:${file}:tier=${tier} source mismatch`);
    }
    // 只比较文件集合还会放过同来源内互换（例如 TS 与 TSX），此时每个文件的摘要依然正确。
    const grammar = id === "c" ? "cpp" : id === "csharp" ? "c-sharp" : id;
    if (file !== `tree-sitter-${grammar}.wasm`) {
      problems.push(`${id} must use tree-sitter-${grammar}.wasm, got ${file}`);
    }
    if (id !== "c" && !remaining.delete(file)) problems.push(`missing or duplicate=${file}`);
  }
  if (!ids.has("c") || !ids.has("cpp")) problems.push("missing c/cpp alias");
  if (remaining.size) problems.push(`extra=${[...remaining].join(",")}`);
  if (problems.length) {
    throw new Error(
      `[context-engine] grammar manifest differs from LANGUAGE_REGISTRY: ${problems.join("; ")}`,
    );
  }
}

async function resolveSourceRoots(contextEngineRoot) {
  // 远端组包可传 workspace 软链；先回到真实包根，避免 Node 把源码注册表当 node_modules 内的 TS。
  const engineRoot = await realpath(contextEngineRoot);
  const packageJsonPath = join(engineRoot, "package.json");
  const manifest = await readPackageManifest(packageJsonPath);
  if (manifest.name !== "@zcode/context-engine") {
    throw new Error(`[context-engine] expected @zcode/context-engine at ${packageJsonPath}`);
  }
  const requireFromEngine = createRequire(packageJsonPath);
  const roots = { [CONTEXT_ENGINE_VENDORED_WASM_PACKAGE]: join(engineRoot, "wasm") };
  for (const packageName of [WEB_TREE_SITTER_PACKAGE, VSCODE_TREE_SITTER_PACKAGE]) {
    const version = enginePackage.dependencies[packageName];
    if (!version || manifest.dependencies?.[packageName] !== version) {
      throw new Error(`[context-engine] ${packageJsonPath} must declare ${packageName}@${version}`);
    }
    // web 不导出 package.json。用 JS 入口锚定包根，再独立校验 WASM 子路径，不能用被重定向的 WASM 反推来源。
    const anchor = packageName === WEB_TREE_SITTER_PACKAGE ? packageName : `${packageName}/package.json`;
    const root = dirname(requireFromEngine.resolve(anchor));
    roots[packageName] = root;
  }
  await assertRegistryMatchesManifest(engineRoot);
  for (const [packageName, packageRoot] of Object.entries(roots)) {
    await verifiedRuntimePackageFiles(packageName, packageRoot);
    if (packageName === CONTEXT_ENGINE_VENDORED_WASM_PACKAGE) continue;
    for (const file of Object.keys(runtimeWasmSha256ByPackage[packageName])) {
      assertEntryResolution(requireFromEngine, `${packageName}/${file}`, join(packageRoot, file));
    }
  }
  return roots;
}

function assertAssetPath(actual, expected, label) {
  // 只检查“位于包内”会接受重定向到同包 debug/ 的导出；软链指向仓库同名文件也不是可分发资产。
  if (relative(expected, actual) !== "") {
    throw new Error(
      `[context-engine] runtime asset resolved outside expected path: ${label} -> ${actual} (expected ${expected})`,
    );
  }
}

async function verifyAsset(packageRoot, packageName, file) {
  const label = `${packageName}/${file}`;
  const path = join(packageRoot, file);
  let physicalPath;
  try {
    physicalPath = await realpath(path);
  } catch (cause) {
    throw new Error(`[context-engine] missing runtime asset ${label}: ${path}`, { cause });
  }
  assertAssetPath(physicalPath, path, label);
  const bytes = await readFile(path);
  if (!bytes.length) throw new Error(`[context-engine] empty runtime asset: ${label}: ${path}`);
  if (file === "package.json") {
    const manifest = JSON.parse(bytes.toString("utf8"));
    if (manifest.name !== packageName) throw new Error(`[context-engine] unexpected package name: ${path}`);
    // 跳过 prepare 复用已发布目录时也要校验绑定版本；相同的 WASM 摘要不能证明 JS 入口正确。
    const version = enginePackage.dependencies[packageName];
    if (version && manifest.version !== version) {
      throw new Error(`[context-engine] expected ${packageName}@${version}, got ${manifest.version}: ${path}`);
    }
    if (
      packageName === WEB_TREE_SITTER_PACKAGE &&
      (manifest.exports?.["."]?.import !== "./tree-sitter.js" ||
        manifest.exports?.["."]?.require !== "./tree-sitter.cjs" ||
        manifest.exports?.["./tree-sitter.wasm"] !== "./tree-sitter.wasm")
    ) {
      throw new Error(`[context-engine] unexpected web-tree-sitter exports: ${path}`);
    }
  }
  if (file.endsWith(".wasm")) {
    // 来源、暂存、asar sidecar 与 SEA 都走同一个必检分支；漏填摘要也必须失败。
    const expected = runtimeWasmSha256ByPackage[packageName][file];
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) {
      throw new Error(
        `[context-engine] WASM SHA-256 mismatch for ${label}: ${path} (expected ${expected}, got ${actual})`,
      );
    }
  }
  return path;
}

// SEA 的 TUI worker 从独立解压目录加载 JS/WASM，也只能收集同一份已校验的运行时白名单。
export async function verifiedRuntimePackageFiles(packageName, packageRoot) {
  // 合成包的定位标记由 stage 生成，不从开发环境的 node_modules 借用。
  const files = CONTEXT_ENGINE_RUNTIME_FILES[packageName].filter(
    (file) => packageName !== CONTEXT_ENGINE_VENDORED_WASM_PACKAGE || file !== "package.json",
  );
  for (const file of files) await verifyAsset(packageRoot, packageName, file);
  return files;
}

function assertEntryResolution(fromEntry, specifier, expectedPath) {
  let actual;
  try {
    actual = fromEntry.resolve(specifier);
  } catch (cause) {
    throw new Error(`[context-engine] staged asset is not resolvable: ${specifier}`, { cause });
  }
  assertAssetPath(actual, expectedPath, specifier);
}

async function publishedModulesRoot(nodeModulesDir) {
  // macOS 临时目录的 /var → /private/var 是合法的，但发行目录里的 node_modules
  // 本身不能是指向开发依赖的链接，否则复制后就会缺件，也不能在 staging 中沿链接删除原包。
  const root = await realpath(nodeModulesDir);
  const expected = join(await realpath(dirname(nodeModulesDir)), basename(nodeModulesDir));
  assertAssetPath(root, expected, nodeModulesDir);
  return root;
}

export async function verifyContextEngineAssets(
  nodeModulesDir,
  { wasmOnly = false, entryFile } = {},
) {
  const root = await publishedModulesRoot(nodeModulesDir);
  const fromEntry = entryFile ? createRequire(await realpath(entryFile)) : undefined;
  if (fromEntry) {
    if (!(await stat(entryFile)).isFile()) {
      throw new Error(`[context-engine] invalid entry: ${entryFile}`);
    }
    if (!wasmOnly) {
      assertEntryResolution(
        fromEntry,
        WEB_TREE_SITTER_PACKAGE,
        join(root, WEB_TREE_SITTER_PACKAGE, "tree-sitter.cjs"),
      );
    }
  }
  for (const [packageName, files] of Object.entries(CONTEXT_ENGINE_RUNTIME_FILES)) {
    for (const file of files) {
      const wasm = file.endsWith(".wasm");
      // treeSitter.ts 从合成包 package.json 定位整棵依赖树。只有纯 asar sidecar 不需要此标记。
      const marker = packageName === CONTEXT_ENGINE_VENDORED_WASM_PACKAGE && file === "package.json";
      if (wasmOnly && !wasm && !(fromEntry && marker)) continue;
      const path = await verifyAsset(join(root, packageName), packageName, file);
      // JS、LICENSE 等私有文件按物理路径核验，不能把未导出的子路径当成可公开解析的 API。
      if (fromEntry && (wasm || marker)) assertEntryResolution(fromEntry, `${packageName}/${file}`, path);
    }
  }
}

export async function stageContextEngineAssets({
  contextEngineRoot,
  nodeModulesDir,
  stripSourcemaps,
  entryFile,
}) {
  // 各发行入口先核对完整来源，再触碰输出目录。缺 JS、缺 WASM 或摘要错误不得留下半套依赖。
  const sources = await resolveSourceRoots(contextEngineRoot);

  const packages = [];
  const packageNames = Object.keys(CONTEXT_ENGINE_RUNTIME_FILES);
  await mkdir(nodeModulesDir, { recursive: true });
  const root = await publishedModulesRoot(nodeModulesDir);
  // 所有目标都确认独立后才能进入带 rm 的写入/清理逻辑，尤其要防止 @scope 联接重定向到源码。
  for (const packageName of packageNames) {
    const target = join(root, packageName);
    const parent = dirname(target);
    if (parent !== root) {
      await mkdir(parent, { recursive: true });
      assertAssetPath(await realpath(parent), parent, packageName);
    }
    if (relative(sources[packageName], target) === "") {
      throw new Error(`[context-engine] staging would overwrite source package: ${target}`);
    }
  }
  try {
    for (const packageName of packageNames) {
      const files = CONTEXT_ENGINE_RUNTIME_FILES[packageName];
      const target = join(nodeModulesDir, packageName);
      await rm(target, { recursive: true, force: true });
      for (const relativePath of files) {
        const destination = join(target, relativePath);
        await mkdir(dirname(destination), { recursive: true });
        if (packageName === CONTEXT_ENGINE_VENDORED_WASM_PACKAGE && relativePath === "package.json") {
          await writeFile(
            destination,
            `${JSON.stringify({ name: packageName, private: true }, null, 2)}\n`,
            "utf8",
          );
          continue;
        }

        const source = join(sources[packageName], relativePath);
        if (stripSourcemaps && /\.c?js$/u.test(relativePath)) {
          await writeFile(destination, stripSourcemaps(await readFile(source, "utf8")), "utf8");
        } else {
          await copyFile(source, destination);
        }
      }
      packages.push({ moduleName: packageName, filesCopied: files.length });
    }

    await verifyContextEngineAssets(nodeModulesDir, { entryFile });
    return packages;
  } catch (error) {
    // 这些目录由本函数独占；失败时全部清掉，避免旧包和新包混合后被后续重试误用。
    await Promise.all(
      packageNames.map((packageName) =>
        rm(join(nodeModulesDir, packageName), { recursive: true, force: true }),
      ),
    );
    throw error;
  }
}

export async function collectSeaContextEngineAssets(contextEngineRoot) {
  const sources = await resolveSourceRoots(contextEngineRoot);
  const assets = {};
  for (const [packageName, hashes] of Object.entries(runtimeWasmSha256ByPackage)) {
    for (const file of Object.keys(hashes)) {
      if (packageName === VSCODE_TREE_SITTER_PACKAGE && file === "wasm/tree-sitter.wasm") continue;
      const key = `context-engine/wasm/${basename(file)}`;
      if (Object.hasOwn(assets, key)) throw new Error(`[context-engine] duplicate SEA asset: ${key}`);
      assets[key] = join(sources[packageName], file);
    }
  }
  return assets;
}
