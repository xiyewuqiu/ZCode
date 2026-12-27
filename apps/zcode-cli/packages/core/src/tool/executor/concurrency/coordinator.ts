import { normalizeToolConcurrency, type ToolConcurrencyResource } from "../../concurrency-policy.js";

type Limit = Readonly<Pick<ToolConcurrencyResource, "key" | "capacity">>;

export interface ToolConcurrencyLease {
  release(): void;
}

export interface ToolConcurrencyCoordinatorOptions {
  maxConcurrency: number;
  /** 只限制等待区，不限制独立资源的数量；溢出的请求仍可逐个取消。 */
  queueLimit?: number;
}

/** 每个显式收窄的批次一份，仅由 coordinator 在发票和还票时记账。 */
interface BatchWindow {
  readonly capacity: number;
  active: number;
}

interface PendingRequest {
  resource: ToolConcurrencyResource;
  model?: Limit;
  batch?: BatchWindow;
  resolve: (lease: ToolConcurrencyLease) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
}

type Queues = Map<string, Set<PendingRequest>>;

interface SignalWaiters {
  requests: Set<PendingRequest>;
  onAbort: () => void;
}

interface ActiveLane {
  count: number;
  /** 每种在飞上限对应的 lease 数；通常只有独占和 owner 宽度两种。 */
  limits: Map<number, number>;
}

const DEFAULT_QUEUE_MULTIPLIER = 4;
const MIN_QUEUE_LIMIT = 16;

function enqueue(queues: Queues, request: PendingRequest): void {
  const key = request.resource.key;
  const lane = queues.get(key);
  if (lane) lane.add(request);
  else queues.set(key, new Set([request]));
}

function remove(queues: Queues, request: PendingRequest): boolean {
  const key = request.resource.key;
  const lane = queues.get(key);
  if (!lane?.delete(request)) return false;
  if (!lane.size) queues.delete(key);
  return true;
}

function canDispatch(batch?: BatchWindow): boolean {
  return !batch || batch.active < batch.capacity;
}

function oldestEligible(queues: Queues, key: string): PendingRequest | undefined {
  const lane = queues.get(key);
  if (!lane) return undefined;
  // 只跳过本批额度已用尽的请求，不把它们移到队尾。资源锁或模型限额挡住的队首仍不能被插队。
  for (const request of lane) {
    if (canDispatch(request.batch)) return request;
  }
  return undefined;
}

export function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new Error("Tool concurrency admission cancelled");
}

function hasRoom(lanes: Map<string, ActiveLane>, { key, capacity }: Limit): boolean {
  const lane = lanes.get(key);
  if (!lane) return true;
  if (lane.count >= capacity) return false;
  // 后来的宽请求不能挤进窄票或独占票；窄票退出才能恢复原宽度。
  for (const limit of lane.limits.keys()) {
    if (lane.count >= limit) return false;
  }
  return true;
}

function occupy(lanes: Map<string, ActiveLane>, { key, capacity }: Limit): () => void {
  let lane = lanes.get(key);
  if (!lane) {
    lane = { count: 0, limits: new Map() };
    lanes.set(key, lane);
  }
  lane.count++;
  lane.limits.set(capacity, (lane.limits.get(capacity) ?? 0) + 1);
  return () => {
    const remaining = lane.limits.get(capacity)! - 1;
    if (remaining) lane.limits.set(capacity, remaining);
    else lane.limits.delete(capacity);
    if (--lane.count === 0) lanes.delete(key);
  };
}

/**
 * 一个工作区或本地执行器的资源公平准入器。
 *
 * - 资源按 key 分桶，不把所有 Agent 粗合并成一个总数；
 * - key 内按到达顺序发放，key 间轮转补位，满载资源不能阻挡空闲资源；
 * - queueLimit 只限制等待区，超过后让调用方停在 acquire，形成可取消背压；
 * - 取消只移除尚未开始的请求，已开始的工具仍由原有 signal/handler 取消链收尾。
 */
export class ToolConcurrencyCoordinator {
  private readonly maxConcurrency: number;
  private readonly queueLimit: number;
  private readonly pending: Queues = new Map();
  private readonly admissionWaiters: Queues = new Map();
  private readonly waitingBySignal = new Map<AbortSignal, SignalWaiters>();
  private readonly activeByResource = new Map<string, ActiveLane>();
  private readonly activeByModel = new Map<string, ActiveLane>();
  /** 两层共享轮转顺序；同一资源的队首仍从 pending 优先读取。 */
  private readonly waitingKeys = new Set<string>();
  private pendingSize = 0;

  constructor(
    options: ToolConcurrencyCoordinatorOptions,
    private readonly onIdle?: () => void,
  ) {
    this.maxConcurrency = normalizeToolConcurrency(options.maxConcurrency);
    this.queueLimit = normalizeToolConcurrency(
      options.queueLimit,
      Math.max(MIN_QUEUE_LIMIT, this.maxConcurrency * DEFAULT_QUEUE_MULTIPLIER),
    );
  }

  get pendingCount(): number {
    return this.pendingSize;
  }

  get admissionWaiterCount(): number {
    let total = 0;
    for (const lane of this.admissionWaiters.values()) total += lane.size;
    return total;
  }

  get activeCount(): number {
    let total = 0;
    for (const lane of this.activeByResource.values()) total += lane.count;
    return total;
  }

  acquire(
    descriptor: ToolConcurrencyResource,
    signal?: AbortSignal,
    modelLimit?: Limit,
    batch?: BatchWindow,
  ): Promise<ToolConcurrencyLease> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));

    // 共享实例的首位调用者只决定默认等待区大小，不能冻结其他模型或 executor 的宽度。
    const model = modelLimit && {
      key: modelLimit.key,
      capacity: normalizeToolConcurrency(modelLimit.capacity),
    };
    const resource = {
      ...descriptor,
      capacity: Math.min(model?.capacity ?? this.maxConcurrency, normalizeToolConcurrency(descriptor.capacity, 1)),
    };
    const ready = canDispatch(batch) && hasRoom(this.activeByResource, resource) &&
      (!model || hasRoom(this.activeByModel, model));
    if (ready && !this.waitingKeys.has(resource.key) && (!model || !this.waitingKeys.size)) {
      return Promise.resolve(this.grant(resource, model, batch));
    }
    return new Promise<ToolConcurrencyLease>((resolve, reject) => {
      const request = { resource, model, batch, resolve, reject, signal };
      this.waitingKeys.add(resource.key);
      if (this.pendingSize < this.queueLimit) {
        enqueue(this.pending, request);
        this.pendingSize++;
      } else {
        enqueue(this.admissionWaiters, request);
      }
      if (signal) this.watch(signal, request);
      // 其它 key 可能有更早的窄模型请求。按轮转顺序复核，不让新到的宽请求插队。
      if (ready) this.pump();
    });
  }

  private watch(signal: AbortSignal, request: PendingRequest): void {
    // 同一模型流会共用 signal；两层队列共用一个监听，取消时先全部摘除再补位。
    let waiting = this.waitingBySignal.get(signal);
    if (!waiting) {
      const requests = new Set<PendingRequest>();
      const onAbort = () => {
        this.waitingBySignal.delete(signal);
        for (const item of requests) {
          this.unlink(item);
          item.reject(abortReason(signal));
        }
        this.pump();
      };
      waiting = { requests, onAbort };
      this.waitingBySignal.set(signal, waiting);
      signal.addEventListener("abort", onAbort, { once: true });
    }
    waiting.requests.add(request);
  }

  private unlink(request: PendingRequest): void {
    if (remove(this.pending, request)) this.pendingSize--;
    else remove(this.admissionWaiters, request);
    const { key } = request.resource;
    if (!this.pending.has(key) && !this.admissionWaiters.has(key)) this.waitingKeys.delete(key);
    const { signal } = request;
    if (!signal) return;
    const waiting = this.waitingBySignal.get(signal);
    if (waiting?.requests.delete(request) && !waiting.requests.size) {
      signal.removeEventListener("abort", waiting.onAbort);
      this.waitingBySignal.delete(signal);
    }
  }

  private grant(resource: Limit, model?: Limit, batch?: BatchWindow): ToolConcurrencyLease {
    // 分开 await 拿票会让堵在写锁上的调用占掉批次或模型额度，连同组的读都无法派发。
    const freeResource = occupy(this.activeByResource, resource);
    const freeModel = model && occupy(this.activeByModel, model);
    if (batch) batch.active++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        freeResource();
        freeModel?.();
        if (batch) batch.active--;
        this.pump();
      },
    };
  }

  private pump(): void {
    // 归还一个模型槽可能唤醒另一条资源队列，包括仍在高水位外的冷资源。
    // 每轮每个 key 至多一张票，发放后排到轮尾；只在确有进展时再扫下一轮。
    while (this.waitingKeys.size) {
      let progressed = false;
      const blockedModels = new Set<string>();
      for (const key of [...this.waitingKeys]) {
        const request = oldestEligible(this.pending, key) ?? oldestEligible(this.admissionWaiters, key);
        if (!request) continue;
        const { signal, resource, model } = request;
        if (signal?.aborted) {
          this.unlink(request);
          request.reject(abortReason(signal));
          progressed = true;
          continue;
        }
        if (!hasRoom(this.activeByResource, resource)) continue;
        if (model && (blockedModels.has(model.key) || !hasRoom(this.activeByModel, model))) {
          // 等待较窄模型上限时不能持续用别的宽资源补满；写锁本身忙则不预留模型槽。
          blockedModels.add(model.key);
          continue;
        }
        this.unlink(request);
        if (this.waitingKeys.delete(key)) this.waitingKeys.add(key);
        request.resolve(this.grant(resource, model, request.batch));
        progressed = true;
      }
      if (!progressed) break;
    }
    this.refill();
    if (!this.activeByResource.size && !this.waitingKeys.size) this.onIdle?.();
  }

  private refill(): void {
    // Map 的插入顺序就是轮转顺序。每轮每个 key 补一个，再把余下的同 key 请求移至轮尾。
    // 补位不重新进入 acquire，避免大量取消/释放时递归 pump 或重复注册监听。
    while (this.pendingSize < this.queueLimit) {
      const next = this.admissionWaiters.entries().next();
      if (next.done) return;
      const [key, lane] = next.value;
      const request = lane.values().next().value!;
      this.admissionWaiters.delete(key);
      lane.delete(request);
      if (lane.size) this.admissionWaiters.set(key, lane);
      enqueue(this.pending, request);
      this.pendingSize++;
    }
  }
}
