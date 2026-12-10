import type { ContextEngine } from "./contract.js";

/**
 * `@zcode/context-engine` 标准调用示例。
 */
export async function exampleContextEngineQuery(engine: ContextEngine, workspacePath: string) {
  await engine.refresh(workspacePath);
  const result = await engine.queryContext({
    workspacePath,
    query: "verify session token authentication",
    limit: 8,
  });
  return result.items;
}
