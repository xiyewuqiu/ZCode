import { normalizeToolConcurrency } from "../concurrency-policy.js";
import type { ToolExecutorDeps } from "./types.js";
import type { AcquireToolLease } from "./concurrency/admission.js";
import { abortReason, ToolConcurrencyCoordinator } from "./concurrency/coordinator.js";

export { ToolCallAdmission, type AcquireToolLease } from "./concurrency/admission.js";
export { ToolConcurrencyCoordinator };
export type { ToolConcurrencyCoordinatorOptions, ToolConcurrencyLease } from "./concurrency/coordinator.js";
export { independentGroupKeys, planWorkers, type BatchLane } from "./concurrency/planning.js";

const coordinators = new WeakMap<object, ToolConcurrencyCoordinator>();
const workspaces = new Map<string, ToolConcurrencyCoordinator>();

/** 每批只快照身份，不长期持有共享表项。换槽、下一轮 worker 都按同一份身份重新找活跃表。 */
export function createToolLeaseAcquirer(
  deps: ToolExecutorDeps,
  model = deps.model,
  batchWidth?: number,
): AcquireToolLease {
  const capacity = normalizeToolConcurrency(deps.maxConcurrency);
  const width = normalizeToolConcurrency(batchWidth, capacity);
  const batch = width < capacity ? { capacity: width, active: 0 } : undefined;
  const local = getToolConcurrencyCoordinator(deps, capacity);
  const identity = deps.getWorkspaceIdentity?.()?.trim() || deps.workspaceIdentity?.trim() ||
    deps.workspaceKey?.trim() || deps.indexWorkspaceRoot || deps.getWorkspaceRoot?.();
  // 直建 executor 默认根为 '.'，不能把互不相关的匿名运行时绑定到一起。
  const workspace = identity && identity !== "."
    ? JSON.stringify([identity, deps.remoteSessionId?.trim() || null])
    : undefined;
  const budget = {
    key: JSON.stringify(model ? [model.providerId, model.modelId] : null),
    capacity,
  };
  return (resource, signal) => {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (resource.isolation === "executor") return local.acquire(resource, signal);
    if (!workspace && !model) return local.acquire(resource, signal, undefined, batch);
    let coordinator = local;
    if (workspace) {
      // 不能把第一次查出的实例闭包保存到整个批次：空闲回收后，新批会拿到另一张表。
      const existing = workspaces.get(workspace);
      if (existing) coordinator = existing;
      else {
        coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: capacity }, () => {
          workspaces.delete(workspace);
        });
        workspaces.set(workspace, coordinator);
      }
    }
    // 写锁只看工作区；读、网络等资源独立按模型分桶，但合计仍受该模型的预算约束。
    const lane = resource.isolation === "workspace"
      ? resource
      : { ...resource, key: JSON.stringify([budget.key, resource.key]) };
    return coordinator.acquire(lane, signal, budget, batch);
  };
}

/** 无工作区的旧入口、独立成员和控制类调用仅共享本执行器的资源。 */
export function getToolConcurrencyCoordinator(
  owner: object,
  maxConcurrency: number,
): ToolConcurrencyCoordinator {
  const existing = coordinators.get(owner);
  if (existing) return existing;
  const created = new ToolConcurrencyCoordinator({ maxConcurrency });
  coordinators.set(owner, created);
  return created;
}
