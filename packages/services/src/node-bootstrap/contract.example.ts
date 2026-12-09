import type { CuaLocalRuntime, CuaLocalHelperHandle } from "./contract.js";

export function exampleNodeBootstrap<THelper extends CuaLocalHelperHandle>(
  runtime: CuaLocalRuntime<THelper>,
): void {
  void runtime.isCuaEnabledForContext(undefined);
}
