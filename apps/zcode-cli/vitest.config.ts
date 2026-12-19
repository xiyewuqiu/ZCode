import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

/**
 * 把「materialize 到 node_modules 里的 workspace 包文件」重定向回仓库源码路径。
 *
 * 为什么需要：本机无法创建文件软链，scripts/dev/materialize-workspace-links.mjs 用
 * 「真实目录 + 硬链接」替代 pnpm 的 workspace 软链。真实 pnpm 布局下
 * `node_modules/@zcode/shared` 是软链，Node 解析后 realpath 落在仓库源码目录，
 * Node 26 的默认类型剥离照常工作；换成真实目录后 `.ts` 仍在 node_modules 里，
 * Node 直接拒绝：
 *   Error: Stripping types is currently unsupported for files under node_modules
 * 该错误发生在 Node 自己的模块加载阶段，早于 Vite 的 resolve.alias，所以别名救不了；
 * 也不能靠 `test.server.deps.inline`——那样 Vite 全权接管 @zcode 解析，会解析不到
 * `@zcode/adapters/config` 这类子路径导出（见 874b6fbf）。
 *
 * 这里只做一次「路径搬家」：先用 Vite 自己的解析器（它支持 exports 子路径）拿到
 * 目标，再把落在 node_modules 里的路径换成仓库内同名文件的真实路径。换过去之后
 * 文件不在 node_modules 下，Node/Vite 都会按普通源码处理，类型剥离限制自然不存在。
 *
 * 关键性质：**在 CI（pnpm 软链）下这个插件是空操作**。软链布局解析出来已是仓库
 * 真实路径，不含 `node_modules/@zcode/...`，正则不匹配就直接放行。所以它只修
 * 「本机无软链」这一种环境差异，不影响正常安装的解析行为。
 */
function workspaceEscapePlugin(repoRoot: string): Plugin {
  const WORKSPACE_ROOTS = ["packages", "apps/zcode-cli/packages", "apps/zcode-cli/tools"];

  // 包名（完整 @zcode/xxx）→ 包目录绝对路径。只在配置加载时扫一次。
  const packageDirs = new Map<string, string>();
  for (const base of WORKSPACE_ROOTS) {
    const absBase = join(repoRoot, base);
    let entries;
    try {
      entries = readdirSync(absBase, { withFileTypes: true });
    } catch {
      continue; // 该根不存在（裁剪过的 checkout）就跳过，不阻塞其余根
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestFile = join(absBase, entry.name, "package.json");
      if (!existsSync(manifestFile)) continue;
      try {
        const name = JSON.parse(readFileSync(manifestFile, "utf8")).name;
        if (typeof name === "string" && name.startsWith("@zcode/")) {
          packageDirs.set(name, join(absBase, entry.name));
        }
      } catch {
        // 坏 manifest 跳过：单个包坏了不该让整个测试配置加载失败
      }
    }
  }

  return {
    name: "zcode-workspace-escape",
    enforce: "pre",
    async resolveId(source, importer, options) {
      // 只处理 workspace 包名；第三方依赖一律走默认（external）解析。
      if (!source.startsWith("@zcode/") || !importer) return null;
      // skipSelf 防止递归调用自己；options 透传保证 ssr/external 等条件一致。
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      // 形如 .../node_modules/@zcode/<leaf>/<rest>
      const match = /[\\/]node_modules[\\/]@zcode[\\/]([^\\/]+)[\\/](.+)$/u.exec(resolved.id);
      if (!match) return null; // 软链布局：已是仓库真实路径，无需干预
      const packageDir = packageDirs.get(`@zcode/${match[1]}`);
      if (!packageDir) return null;
      const target = join(packageDir, match[2]!);
      if (!existsSync(target)) return null; // 解析到的文件源码里没有，交回默认行为
      return { id: target };
    },
  };
}

export default defineConfig({
  plugins: [workspaceEscapePlugin(resolve(import.meta.dirname, "../.."))],
  test: {
    // Bugfix: 外部 zcode-cli 历史里同时存在 test/ 和 tests/ 目录；合入 apps 后需要同时保留两种约定，避免新增包测试被根 include 规则过滤掉。
    include: [
      "test/**/*.test.ts",
      "tests/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
      "packages/*/tests/**/*.test.ts",
    ],
  },
});
