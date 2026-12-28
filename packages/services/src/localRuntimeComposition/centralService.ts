import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import {
  IBotsService,
  IManagedWorktreeInventoryService,
  IManagedWorktreeService,
  ITerminalService,
  IZCodeAgentService,
  IZCodeSessionService,
  IZCodeTaskService,
  type ServiceCollection,
  type ZCodeAgentWorkspaceTarget,
} from "../index.js";
import type { LocalRuntimeComposition } from "../localRuntimeComposition.js";

/** 只供执行进程内部取证。窗口写入只能走 Main 配对的 resident 连接。 */
export interface LocalCentralService {
  readonly processId: number;
  probeIdle(): Promise<boolean>;
  getWorkspaceRuntimeIdentity: IZCodeAgentService["getWorkspaceRuntimeIdentity"];
}

type Composition = Pick<LocalRuntimeComposition<ServiceCollection>, "services">;
type DesktopProcess = {
  readonly services: ServiceCollection;
  readonly role: "central" | "surface";
  publication?: { owner: Composition; service: LocalCentralService };
};

// 一个 UtilityProcess 只承载一个本地角色。物理发现和窗口路由始终在 Main 的 Hub，
// 这里不按环境、workspace 或窗口另做缓存，是否 ready 直接读原组合。
let localProcess: DesktopProcess | undefined;

export function bindLocalExecutionProcess(services: ServiceCollection, role: DesktopProcess["role"]): void {
  // 修复原因（2026-12-27）：start 单飞只约束同一个组合。第二个组合在读库前就会构造
  // Agent、占用传输并安装后台监听，必须在第一次装配副作用之前排除重复入口。
  if (localProcess) throw new Error("Desktop execution process already bound");
  localProcess = { services, role };
}

export function releaseLocalExecutionProcess(services: ServiceCollection): void {
  if (localProcess?.services === services && services.lifecycle === "closed") localProcess = undefined;
}

function requireProcess(services: ServiceCollection, role: DesktopProcess["role"]): DesktopProcess {
  if (localProcess?.services !== services || localProcess.role !== role || services.lifecycle !== "open") {
    throw new Error("fault.host.draining");
  }
  return localProcess;
}

export function discoverLocalCentralService(): LocalCentralService | undefined {
  const entry = localProcess;
  if (!entry?.publication || entry.publication.owner.services !== entry.services) return;
  return entry.publication.service;
}

function assertLocalTarget(target: ZCodeAgentWorkspaceTarget): void {
  if (typeof target.workspacePath !== "string" || !target.workspacePath.trim() ||
      target.remoteSessionId !== undefined || (target.workspaceIdentity !== undefined &&
        (typeof target.workspaceIdentity !== "string" || isRemoteWorkspaceIdentity(target.workspaceIdentity.trim())))) {
    throw new Error("Local execution requires a local workspace");
  }
}

interface CentralStartup {
  readTaskIndex(): Promise<void>;
  isCurrent(): boolean;
  activate(): void;
  probeIdle(agent: IZCodeAgentService): Promise<boolean>;
}

/** 读库参加原集合的排空；同步提交由组合在异步准备完成且没有收到关闭后调用。 */
export function prepareLocalCentralService(
  services: ServiceCollection,
  owner: Composition,
  startup: CentralStartup,
): Promise<() => void> {
  const entry = requireProcess(services, "central");
  const agent = services.get(IZCodeAgentService);
  const tasks = services.get(IZCodeTaskService);
  const assertCurrent = () => {
    if (requireProcess(services, "central") !== entry || entry.publication || !startup.isCurrent() ||
        services.get(IZCodeAgentService) !== agent || services.get(IZCodeTaskService) !== tasks ||
        services.getOptional(ITerminalService)) {
      throw new Error("Local execution root has invalid service bindings");
    }
  };
  const service: LocalCentralService = {
    processId: process.pid,
    async probeIdle() {
      // 修复原因（2026-12-28）：Agent 取证结束到本层 await 返回间也可能进出一次工作。
      // 复用原集合的活动代；探测本身不能进入 runWhileOpen，否则 idleRevision 永远不可用。
      const revision = services.idleRevision;
      if (revision === undefined || discoverLocalCentralService() !== service) return false;
      return (await startup.probeIdle(agent)) === true && services.idleRevision === revision &&
        discoverLocalCentralService() === service;
    },
    async getWorkspaceRuntimeIdentity(target) {
      const { workspacePath, workspaceIdentity, remoteSessionId } = target;
      const workspace = { workspacePath, workspaceIdentity, remoteSessionId };
      assertLocalTarget(workspace);
      const identity = await services.runWhileOpen(() => {
        if (discoverLocalCentralService() !== service) throw new Error("fault.host.draining");
        return agent.getWorkspaceRuntimeIdentity(workspace);
      });
      // 修复原因（2026-12-28）：集合解除在途占用到查询返回之间也能关闭；最后一次复核必须在屏障外。
      if (discoverLocalCentralService() !== service) throw new Error("fault.host.draining");
      return identity;
    },
  };
  return services.runWhileOpen(async () => {
    // 修复原因（2026-12-28）：读索引期间关停会摘除原装配。不能把失效读的成功当成可激活动作交回组合。
    assertCurrent();
    await startup.readTaskIndex();
    assertCurrent();
    return () => {
      assertCurrent();
      services.get(IZCodeSessionService);
      services.get(IManagedWorktreeService);
      services.get(IManagedWorktreeInventoryService);
      startup.activate();
      // 修复原因（2026-12-27）：后台激活会同步回调宿主。只有原集合仍有效才可提交，
      // 并且原组合进入 ready 之前，发现和实际 Worker 分配都不能拿到这个地址。
      assertCurrent();
      services.get(IBotsService);
      entry.publication = { owner, service: Object.freeze(service) };
    };
  });
}

/** 接入原集合的关闭屏障，不在会话或命令维度再排队。 */
export function runLocalCentralOperation<T>(
  services: ServiceCollection,
  target: ZCodeAgentWorkspaceTarget,
  run: (assertCurrent: () => void) => Promise<T>,
): Promise<T> {
  return services.runWhileOpen(() => {
    requireProcess(services, "central");
    assertLocalTarget(target);
    const service = discoverLocalCentralService();
    if (!service) throw new Error("Local central service is not ready");
    // 修复原因（2026-12-27）：库读取和 worktree 闸门都可能跨过关闭。只在副作用前
    // 复核本次进入的根；投递后的 ACK 属于原命令，不能因收尾期间换代而把它改成失败。
    return run(() => {
      if (discoverLocalCentralService() !== service) throw new Error("fault.host.draining");
    });
  });
}

/** Agent manager 在环境准备前后各检查一次。窗口的无身份 chat 分配另在项目判定处拒绝。 */
export function assertLocalWorkerSpawn(
  services: ServiceCollection,
  role: DesktopProcess["role"],
  target: ZCodeAgentWorkspaceTarget,
): void {
  requireProcess(services, role);
  assertLocalTarget(target);
  if (role === "central") {
    if (!discoverLocalCentralService()) throw new Error("Local central service is not ready");
  } else if (target.workspaceIdentity !== undefined) {
    throw new Error("Window surface cannot launch a workspace Worker");
  }
}
