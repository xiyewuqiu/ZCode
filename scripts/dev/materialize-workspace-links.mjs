/**
 * 用「真实目录 + 复制 package.json」替代 workspace 软链。
 *
 * 为什么需要它：当前 Windows 环境上，Node 无法解析 pnpm 创建的 workspace 软链
 * （读取 `.node_modules/@zcode/xxx/package.json` 报 UNKNOWN / ENOENT，而目标文件
 * 直接读完全正常）。PowerShell 新建的符号链接同样失败，说明这台机器上符号链接
 * 被系统级限制（未开开发者模式且非管理员）。
 *
 * 由于所有 workspace 包的 `exports` 都直接指向源码（`./src/...`），
 * 一个只有 `package.json` 的真实目录就足以让 Node 正确解析。
 *
 * 这是本机环境的 workaround，不进仓库逻辑：正式 CI 用 pnpm 正常安装即可。
 */
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * 递归同步成硬链接。
 *
 * 为什么是「同步」而不是「建一次」：编辑器保存通常先写临时文件再 rename，
 * 这会换掉源文件的 inode，旧硬链接仍指向已经没人用的旧 inode。结果是
 * node_modules 里留着上一次的内容副本——typecheck 报的错误和源码对不上，
 * 而且重跑不带 force 的脚本会因为「目录已存在」直接跳过，问题长期潜伏。
 *
 * 所以每次都比对 size + mtime：一致就跳过（硬链接本来就同 inode），
 * 不一致就删掉重建。同时清掉源目录里已经不存在的条目，避免残留。
 */
function syncTree(from, to, options = {}) {
  mkdirSync(to, { recursive: true });
  const sourceNames = new Set();
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) {
      sourceNames.add(entry.name);
      syncTree(src, dst, options);
      continue;
    }
    // package.json 由调用方决定如何写（可能被改写），这里不参与同步。
    if (entry.name === "package.json") continue;
    sourceNames.add(entry.name);
    if (!options.force && isSameFile(src, dst)) continue;
    try {
      rmSync(dst, { force: true });
    } catch {
      /* 目标不存在或不可删，下面 link 会再失败一次并记录 */
    }
    try {
      linkSync(src, dst);
    } catch {
      try {
        copyFileSync(src, dst);
      } catch {
        /* 单个文件失败不影响其余 */
      }
    }
  }
  // 源里没有、目标里还留着的条目属于过期副本。
  for (const entry of readdirSync(to, { withFileTypes: true })) {
    if (sourceNames.has(entry.name)) continue;
    if (entry.name === "package.json") continue;
    try {
      rmSync(join(to, entry.name), { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  }
}

/** 目标是否是源的最新硬链接：同 inode 必然一致，退化为 size + mtime 比对。 */
function isSameFile(src, dst) {
  let srcStat;
  let dstStat;
  try {
    srcStat = lstatSync(src);
    dstStat = lstatSync(dst);
  } catch {
    return false;
  }
  if (!dstStat.isFile() || !srcStat.isFile()) return false;
  // 同一 inode 直接判定一致：这是硬链接的正常状态，省掉时间戳精度问题。
  if (srcStat.ino !== 0 && srcStat.ino === dstStat.ino) return true;
  return srcStat.size === dstStat.size && srcStat.mtimeMs === dstStat.mtimeMs;
}

/**
 * 按 manifest 里 exports/main/types 实际指向的路径，把对应文件/目录链接进去。
 *
 * 为什么不能硬编码 src/dist：不同包的 exports 落点不一样。多数指向 `./src/...`，
 * 但 zcode-cua 指向包根（`./index.js`），只复制 src/dist 会让这些包的子路径
 * （`@zcode/zcode-cua/broker`）解析失败。
 */
function linkPackageEntries(packageDir, destDir, manifestText) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return;
  }

  // 双份复制（src + dist），exports 原样保留。
  //
  // 这样 Node 运行时会按 exports 走 src，tsc 则通过各包自己的 tsconfig
  // references 读 dist 声明——与真实 pnpm 安装的行为一致。
  const effective = manifest;

  const referenced = new Set();
  const visit = (value) => {
    if (typeof value === "string") {
      const match = /^\.\/([^/]+)/u.exec(value);
      if (match) referenced.add(match[1]);
      return;
    }
    if (value && typeof value === "object") for (const child of Object.values(value)) visit(child);
  };
  visit(effective.exports);
  visit(effective.main);
  visit(effective.types);
  visit(effective.module);
  // dist 与 src 一律都放：exports 只声明入口，但包内 `#src/...` 别名、
  // 以及 `types` 指向的声明文件可能分布在两处。少放一个就会出现
  // 「同环境 pnpm 能解析、这里不能」的差异。
  referenced.add("src");
  referenced.add("dist");
  for (const entry of referenced) {
    const src = join(packageDir, entry);
    if (!existsSync(src)) continue;
    const dst = join(destDir, entry);
    let stat;
    try {
      stat = lstatSync(src);
    } catch {
      continue;
    }
    if (stat.isDirectory()) syncTree(src, dst);
    else if (stat.isFile()) {
      if (isSameFile(src, dst)) continue;
      try {
        rmSync(dst, { force: true });
      } catch {
        /* 忽略 */
      }
      try {
        linkSync(src, dst);
      } catch {
        try {
          copyFileSync(src, dst);
        } catch {
          /* 忽略单文件失败 */
        }
      }
    }
  }

  // 包根的散文件也要带过来，分两类：
  //
  // 1. 许可证与声明类（LICENSE/COPYING/NOTICE）：打包脚本会遍历 node_modules
  //    里每个包，读 license 字段或这些文件来生成第三方声明。workspace 包大多没
  //    声明 license 字段，真实 pnpm 软链能直接看到包目录里的文件，这里若不带
  //    就会报 "Missing license for bundled dependency"。
  //
  // 2. 包根的脚本/样式资源（*.mjs / *.css / *.json 等）：有些源码用相对路径
  //    引用包根文件，例如 @zcode/ui 里 `import '../lucide-colors.mjs'`。
  //    只复制 exports 引用的 src/dist 会让这些相对引用在 node_modules 里悬空，
  //    vite 报 "Can't resolve '../lucide-colors.mjs'"。
  const ROOT_FILE_PATTERN =
    /^(license|licence|copying|notice|third-party-notices)([.-]|$)|\.(mjs|cjs|js|json|css|txt|md)$/iu;
  for (const entry of readdirSync(packageDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name === "package.json") continue; // 已在上面按需写出（可能改写）
    if (!ROOT_FILE_PATTERN.test(entry.name)) continue;
    const dst = join(destDir, entry.name);
    const src = join(packageDir, entry.name);
    if (isSameFile(src, dst)) continue;
    try {
      rmSync(dst, { force: true });
    } catch {
      /* 忽略 */
    }
    try {
      linkSync(src, dst);
    } catch {
      try {
        copyFileSync(src, dst);
      } catch {
        /* 忽略 */
      }
    }
  }

  // manifest 原样复制：pnpm 怎么装，这里就怎么放，不改写任何字段。
  writeFileSync(
    join(destDir, "package.json"),
    readFileSync(join(packageDir, "package.json"), "utf8"),
  );
}

const WORKSPACE_ROOTS = ["packages", "apps/zcode-cli/packages", "apps/zcode-cli/tools"];

/** workspace 包名 → 包目录。 */
const packages = new Map();
for (const base of WORKSPACE_ROOTS) {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(base, entry.name);
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    try {
      const name = JSON.parse(readFileSync(manifest, "utf8")).name;
      if (typeof name === "string" && name.startsWith("@zcode/")) {
        packages.set(name.slice("@zcode/".length), dir);
      }
    } catch {
      /* 坏掉的 manifest 跳过，不阻塞其余包 */
    }
  }
}

/** 需要 `@zcode/*` 的 node_modules 目录。 */
const nodeModulesDirs = ["node_modules"];
for (const base of WORKSPACE_ROOTS) {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) nodeModulesDirs.push(join(base, entry.name, "node_modules"));
  }
}

let created = 0;
let replaced = 0;
let resynced = 0;
const failures = [];
for (const nodeModules of nodeModulesDirs) {
  const scope = join(nodeModules, "@zcode");
  for (const [leaf, dir] of packages) {
    const dest = join(scope, leaf);
    // 关键：失效的软链会让 existsSync 返回 false，所以用 lstatSync 判断「条目是否存在」。
    // 直接相信 existsSync 会把「存在但解析不了」当成「不存在」，于是既不替换也不新建。
    let stat;
    try {
      stat = lstatSync(dest);
    } catch {
      stat = null;
    }
    if (stat?.isSymbolicLink()) {
      try {
        rmSync(dest, { recursive: true, force: true });
        replaced += 1;
      } catch {
        continue;
      }
    } else if (stat) {
      // 已存在真实目录：必须继续走同步，不能跳过。
      // 编辑器保存会换 inode，旧硬链接因此变成陈旧副本——跳过就等于让
      // node_modules 停留在旧代码上，typecheck/构建结果与源码不对应。
      resynced += 1;
    }
    try {
      mkdirSync(dest, { recursive: true });
      linkPackageEntries(dir, dest, readFileSync(join(dir, "package.json"), "utf8"));
      if (!stat) created += 1;
    } catch (error) {
      // 静默吞掉会让「目录建了但 manifest 没写」这种半成品混过去，
      // 然后在 typecheck 里表现成「找不到模块」，排查代价极高。所以打出来。
      failures.push(`${leaf}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

if (failures.length > 0) {
  console.log(`失败 ${failures.length} 项：`);
  for (const f of failures.slice(0, 5)) console.log(`  ${f}`);
}
console.log(
  `workspace 包 ${packages.size} 个 | node_modules 目录 ${nodeModulesDirs.length} 个 | 新建 ${created} | 替换软链 ${replaced} | 同步已有 ${resynced}`,
);
