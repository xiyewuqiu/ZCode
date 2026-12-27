import type { CoreSupervisionPort } from "./contract.js";
import { bindSupervisor } from "./index.js";

/** 在开始异步装配之前绑定；由调用方在 Core 资源排空后调用返回的解绑函数。 */
export function bindCoreExample(generation: number, core: CoreSupervisionPort): () => void {
  return bindSupervisor(generation, core);
}
