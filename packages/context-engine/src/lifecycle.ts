import type { ContextEngine } from "./contract.js";

/**
 * 索引生命周期（v3 M2）。
 *
 * `contract.ts` 在 M0 已冻结，`ContextEngine` 接口不能追加方法，所以生命周期入口
 * 以独立接口 + duck typing 暴露：`packages/services/src/context` 用
 * `isContextIndexLifecycle(engine)` 判定后调用，旧 Host/旧引擎不受影响。
 *
 * 实现约定（`ContextIndexer`）：
 * - `pause` 置 paused 并打断在跑构建；
 * - `resume` 清除暂停/取消状态并在未就绪时补跑；
 * - `cancel` 只打断当前构建并丢弃排队路径，已落库数据保留；
 * - 省略 `workspacePath` 表示作用到该实例所有工作区。
 */
export interface ContextIndexLifecycle {
  pause(workspacePath?: string): void;
  resume(workspacePath?: string): void;
  cancel(workspacePath?: string): void;
}

/** duck typing 守卫：只依赖方法存在，不依赖具体类。 */
export function isContextIndexLifecycle(
  engine: ContextEngine,
): engine is ContextEngine & ContextIndexLifecycle {
  const candidate = engine as Partial<ContextIndexLifecycle>;
  return (
    typeof candidate.pause === "function" &&
    typeof candidate.resume === "function" &&
    typeof candidate.cancel === "function"
  );
}
