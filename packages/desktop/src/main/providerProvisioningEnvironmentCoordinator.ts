import type {
  ProviderProvisioningErrorCode,
  ProviderProvisioningLaneStatus,
  ProviderProvisioningSourceTrigger,
  ProviderProvisioningTrigger,
} from "@zcode/shared";

type ExecuteSync = (trigger: ProviderProvisioningTrigger) => Promise<void>;

type LaneResult = NonNullable<
  Extract<ProviderProvisioningLaneStatus, { lane: "present" }>["lastResult"]
>;

interface Registration {
  readonly id: string;
  readonly execute: ExecuteSync;
  /** 该注册所属的 Source 设备；数据同步页按它找到 lane。旧格式连接没有 sourceServerId。 */
  readonly sourceServerId?: string;
}

interface EnvironmentDrain {
  readonly completion: Promise<void>;
  /** 尚未完成的首连原代（阻塞发布）；只是本次 drain 的局部状态，不是另一份完成水位。 */
  onlineGeneration: number | undefined;
}

interface EnvironmentLane {
  readonly registrations: Map<string, Registration>;
  generation: number;
  completedGeneration: number;
  trigger: ProviderProvisioningTrigger;
  drain: EnvironmentDrain | null;
  /** 最近一次真正完成（未被其它注册接管）的执行结果；只在内存中，不持久化。 */
  lastResult?: LaneResult;
}

/** 执行端带固定阶段码的失败；协调器只记录阶段码，不记录远端自由文本。 */
export class ProviderProvisioningExecutionError extends Error {
  constructor(
    message: string,
    readonly errorCode: ProviderProvisioningErrorCode,
  ) {
    super(message);
    this.name = "ProviderProvisioningExecutionError";
  }
}

/**
 * Main 进程只协调 Environment 身份和执行代际；配置与凭据始终由被选中的 Host 现读现传。
 *
 * 数据同步页的最近结果与重试（docs/remote/data-sync.md「模型提供商（只读）」）都以 lane 为唯一数据源：
 *
 * register / requestAll / retry ──▶ lane.generation += 1 ──▶ #startDrain（single-flight）
 *                                                            └─ #drain 循环到 completedGeneration == generation
 *                                                                 每次执行结束 ──▶ lane.lastResult = {at, outcome, errorCode?}
 * getLaneStatus(sourceServerId) ──▶ 找到有该设备注册的 lane ──▶ { running: 任一 drain != null, 最新的 lastResult }
 *
 * 重试只是再推进一次同一条 lane 的 generation：执行中重试会合并进当前 drain 的尾随同步，
 * 不新增第二条同步链路，也没有自动重试或超时放行。合并进的首次上线失败时 drain 提前结束，
 * 由重试自己再起一轮执行本次代际（见 retry）。
 */
export class ProviderProvisioningEnvironmentCoordinator {
  readonly #lanes = new Map<string, EnvironmentLane>();
  readonly #now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now;
  }

  register(
    environmentKey: string,
    registrationId: string,
    execute: ExecuteSync,
    sourceServerId?: string,
  ): {
    initialSync: Promise<void>;
    dispose(): void;
  } {
    const lane = this.#lanes.get(environmentKey) ?? createLane();
    const wasOffline = lane.registrations.size === 0;
    const registration: Registration = {
      id: registrationId,
      execute,
      ...(sourceServerId ? { sourceServerId } : {}),
    };
    lane.registrations.set(registrationId, registration);
    this.#lanes.set(environmentKey, lane);
    if (wasOffline) {
      lane.generation += 1;
      lane.trigger = "environment-online";
    }
    const initialSync = this.#startDrain(lane, wasOffline);
    return {
      initialSync,
      dispose: () => {
        // 修复原因（2026-12-28）：登记号可被后继复用，旧清理只能撤下自己登记的执行者。
        if (lane.registrations.get(registrationId) === registration) lane.registrations.delete(registrationId);
      },
    };
  }

  requestAll(trigger: ProviderProvisioningSourceTrigger): Promise<void> {
    const drains: Promise<void>[] = [];
    for (const lane of this.#lanes.values()) {
      lane.generation += 1;
      lane.trigger = trigger;
      // 修复原因（2026-12-28）：Host 只发送变更通知，不等待发布。合并到首连时，
      // 拒绝仍由登记者的 initialSync 处理，不能再产生一份无人接收的通知拒绝。
      if (lane.registrations.size > 0) drains.push(this.#startDrain(lane).catch(() => undefined));
    }
    return Promise.all(drains).then(() => undefined);
  }

  /**
   * 按设备查询 lane 状态。`waitForIdle` 时等当前 drain（含尾随同步）结束再返回，
   * 让打开时正处于执行中的页面拿到这次执行的结果，不靠轮询或超时。
   */
  getLaneStatus(sourceServerId: string, options: { waitForIdle?: boolean } = {}): Promise<ProviderProvisioningLaneStatus> {
    return (async () => {
      if (options.waitForIdle) {
        await Promise.all(
          this.#findLanes(sourceServerId).map((lane) => lane.drain?.completion.catch(() => undefined)),
        );
      }
      return this.#readStatus(sourceServerId);
    })();
  }

  /**
   * 用户重试：只在设备有 lane 时推进该设备 lane 的 generation（trigger 为 `user-retry`），
   * 等这次推进的代际执行完后返回最新状态。没有 lane 时不执行任何同步。
   */
  async retry(sourceServerId: string): Promise<ProviderProvisioningLaneStatus> {
    const lanes = this.#findLanes(sourceServerId);
    if (lanes.length === 0) return { lane: "none" };
    await Promise.all(
      lanes.map(async (lane) => {
        lane.generation += 1;
        lane.trigger = "user-retry";
        const target = lane.generation;
        // 修复：重试合并进正在执行的首次上线 drain 时，首次失败会从 drain 直接抛出并结束
        // （首连发布屏障，不能等尾随代际），重试推进的代际没有被执行，却返回了首次的失败结果。
        // 修法：drain 结束后本次代际仍未完成就再起一轮；每轮都会推进 completedGeneration
        // 或因注册清空而结束，不会空转。
        while (lane.completedGeneration < target && lane.registrations.size > 0) {
          // 首次上线的失败已记录在 lane 上，这里只等执行结束。
          await this.#startDrain(lane).catch(() => undefined);
        }
      }),
    );
    return this.#readStatus(sourceServerId);
  }

  /**
   * 同一 Source 经不同线路连接会形成不同 lane（Environment key 按 transport 派生，见 R3 §8.3.2），
   * 所以一个设备可能对应多条 lane；只认当前仍有该设备注册的 lane。
   */
  #findLanes(sourceServerId: string): EnvironmentLane[] {
    return [...this.#lanes.values()].filter((lane) =>
      [...lane.registrations.values()].some(
        (registration) => registration.sourceServerId === sourceServerId,
      ),
    );
  }

  /** 多条 lane 时：任一在执行即 running；最近结果取时间最新的一条。 */
  #readStatus(sourceServerId: string): ProviderProvisioningLaneStatus {
    const lanes = this.#findLanes(sourceServerId);
    if (lanes.length === 0) return { lane: "none" };
    let lastResult: LaneResult | undefined;
    for (const lane of lanes) {
      if (lane.lastResult && (!lastResult || lane.lastResult.at >= lastResult.at)) {
        lastResult = lane.lastResult;
      }
    }
    return {
      lane: "present",
      running: lanes.some((lane) => lane.drain !== null),
      ...(lastResult ? { lastResult: { ...lastResult } } : {}),
    };
  }

  #startDrain(lane: EnvironmentLane, online = false): Promise<void> {
    let drain = lane.drain;
    if (!drain) {
      const completion = Promise.withResolvers<void>();
      drain = { completion: completion.promise, onlineGeneration: online ? lane.generation : undefined };
      lane.drain = drain;
      // 先发布 drain 再进入循环：execute 内的同步登记/通知会和它共享同一次执行。
      void this.#drain(lane, drain).then(
        () => {
          if (lane.drain === drain) lane.drain = null;
          completion.resolve();
        },
        (error: unknown) => {
          if (lane.drain === drain) lane.drain = null;
          completion.reject(error);
        },
      );
      return drain.completion;
    }
    // 无登记后新登记把新的首连代交给仍在执行的同一 drain，不另起第二条执行链。
    if (online) drain.onlineGeneration = lane.generation;
    return drain.completion;
  }

  async #drain(lane: EnvironmentLane, drain: EnvironmentDrain): Promise<void> {
    // 修复原因（2026-12-28）：首连等待时 requestAll/retry 会覆盖最新 trigger；登记替换也会改执行者。
    // drain 必须把未完成的首连原代交给当前登记，不能用尾随变更或旧登记迟到结果结清首连。
    while (lane.completedGeneration < lane.generation && lane.registrations.size > 0) {
      const onlineGeneration = drain.onlineGeneration;
      const targetGeneration = onlineGeneration ?? lane.generation;
      const trigger = onlineGeneration === undefined ? lane.trigger : "environment-online";
      const registration = lane.registrations.values().next().value as Registration | undefined;
      if (!registration) return;
      try {
        await registration.execute(trigger);
        // 同步返回到续体执行之间也能换代。成功、失败都只认原登记；失效结果不记账，
        // 原 drain 继续选取当前执行者，无人登记时由循环条件退出。
        if (lane.registrations.get(registration.id) !== registration) continue;
        lane.completedGeneration = targetGeneration;
        if (onlineGeneration === targetGeneration) drain.onlineGeneration = undefined;
        lane.lastResult = { at: this.#now(), outcome: "success" };
      } catch (error) {
        if (lane.registrations.get(registration.id) !== registration) {
          if (lane.registrations.size === 0 && trigger === "environment-online") throw error;
          continue;
        }
        lane.completedGeneration = targetGeneration;
        if (onlineGeneration === targetGeneration) drain.onlineGeneration = undefined;
        lane.lastResult = {
          at: this.#now(),
          outcome: "failed",
          errorCode:
            error instanceof ProviderProvisioningExecutionError
              ? error.errorCode
              : "host-execution-failed",
        };
        // 首次同步是 Remote Workspace 发布屏障，不能把失败吞成已就绪；
        // 已连接后的同步失败只记录在 lane 上，不会从这里抛出。
        if (trigger === "environment-online") throw error;
      }
    }
  }
}

function createLane(): EnvironmentLane {
  return {
    registrations: new Map(),
    generation: 0,
    completedGeneration: 0,
    trigger: "environment-online",
    drain: null,
  };
}
