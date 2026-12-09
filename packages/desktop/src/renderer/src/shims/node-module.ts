/**
 * Renderer 侧的 `node:module` 垫片。
 *
 * 打包进 renderer 的 Emscripten glue（web-tree-sitter 生成的加载器）会先判断
 * `ENVIRONMENT_IS_NODE`，命中分支后调用 `createRequire(import.meta.url)`。浏览器的
 * `node:module` 只有 Vite 生成的空 stub，`createRequire` 是 undefined，调用即抛
 * `TypeError: createRequire is not a function`，整棵 React 树在挂载前就崩掉（白屏）。
 *
 * Renderer 不提供 Node 模块解析能力，所以这里给出显式失败实现：调用方若真去 require
 * 会拿到清晰的错误，而不是一个被吞掉的 undefined 崩溃。
 */
export function createRequire(filename?: string): (id: string) => never {
  return (id: string): never => {
    throw new Error(
      `require("${id}") is not available in the renderer${filename ? ` (from ${filename})` : ""}`,
    );
  };
}

export default { createRequire };
