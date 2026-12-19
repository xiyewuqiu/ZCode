import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Bugfix: 外部 zcode-cli 历史里同时存在 test/ 和 tests/ 目录；合入 apps 后需要同时保留两种约定，避免新增包测试被根 include 规则过滤掉。
    include: [
      "test/**/*.test.ts",
      "tests/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
      "packages/*/tests/**/*.test.ts",
    ],
    // 修复原因：本机无法创建文件软链，scripts/dev/materialize-workspace-links.mjs 用
    // 「真实目录 + 硬链接」替代 pnpm 的 workspace 软链。真实 pnpm 布局下
    // node_modules/@zcode/shared 是软链，Node 解析后 realpath 落在仓库源码目录，
    // 26.x 的类型剥离（default type stripping）照常工作；换成真实目录后文件仍在
    // node_modules 里，Node 直接拒绝：
    //   Error: Stripping types is currently unsupported for files under node_modules
    // 这个错误发生在 Node 自己的模块加载阶段，早于 Vite 的 resolve.alias，所以别名救不了。
    // 解法是让 Vite 把 workspace 源码当「源码」处理而不是外部依赖：inline 后由 Vite
    // 读盘、剥类型并注入模块图，不再交给 Node 原生加载器。
    //
    // 范围只限 @zcode/*（workspace 包），第三方依赖仍走 external；否则 vitest 要处理
    // 整个 node_modules，启动会成倍变慢。
    server: {
      deps: {
        inline: [/@zcode\//],
      },
    },
  },
});
