import { stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { StartupDiskSummary } from "@zcode/shared";

const SAMPLE_INTERVAL_MS = 2000;
// 与外部写锁等待预算同量级。只停止旁路观测，不改变存储准备的执行期限。
const MAX_OBSERVATION_MS = 60 * 60_000;
const MAX_PATHS = 8;
type Reading = { scope: string; availableBytes: number };
type Probe = (path: string) => Promise<Reading>;
type Scope = { device?: string; baseline: number | null; summary: StartupDiskSummary };
type Registration = { sealed: boolean; scope: Scope };

/** 只查目录元数据。首次可能命中祖先目录；永久缓存该设备会把后建挂载点的余量算进旧卷。 */
async function probePath(path: string): Promise<Reading> {
  let parent = dirname(path);
  for (;;) {
    try {
      const { dev } = await stat(parent, { bigint: true });
      const { bavail, bsize } = await statfs(parent, { bigint: true });
      if (bavail < 0n || bsize <= 0n) throw new Error("Invalid storage statistics");
      return { scope: String(dev), availableBytes: Number(bavail * bsize) };
    } catch (error) {
      const next = dirname(parent);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || next === parent) throw error;
      parent = next;
    }
  }
}

function newScope(device?: string, baseline: number | null = null): Scope {
  return {
    device,
    baseline,
    summary: {
      // 未解析路径也不能生成可跨启动关联的路径指纹；设备号只参与本轮内存去重。
      scopeId: randomUUID(),
      observedAvailableDropPeakBytes: null,
      minAvailableBytes: null,
      quality: device === undefined ? "unknown" : baseline === null ? "partial" : "complete",
      sampledAt: null,
    },
  };
}

export class StartupDiskSampler {
  private probe: Probe | undefined;
  private readonly paths = new Map<string, Registration>();
  private terminal?: StartupDiskSummary[];
  private expiresAt = Infinity;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private onSample: ((summary: StartupDiskSummary[]) => void) | undefined;

  constructor(options: { probe?: Probe; onSample?: (summary: StartupDiskSummary[]) => void } = {}) {
    this.probe = options.probe ?? probePath;
    this.onSample = options.onSample;
  }

  private active(): boolean {
    if (this.probe && performance.now() >= this.expiresAt) this.stop();
    return this.probe !== undefined;
  }

  async addPath(path: string): Promise<void> {
    // 合卷后 scope 数会减少，不能靠它限制路径表，否则同卷别名会无限积累。
    if (!this.active() || this.paths.has(path) || this.paths.size >= MAX_PATHS) return;
    const entry = { sealed: false, scope: newScope() };
    this.paths.set(path, entry);
    // 已有查询时留给下一轮，不能并行占用 IO 线程或用写入后的读数补基线。
    if (this.busy) return;
    this.busy = true;
    try {
      await this.read(path, entry, true);
    } finally {
      this.busy = false;
    }
  }

  sealBaseline(path: string): void {
    const entry = this.paths.get(path);
    if (entry) entry.sealed = true;
  }

  start(): void {
    if (this.timer !== undefined || !this.probe) return;
    this.expiresAt = performance.now() + MAX_OBSERVATION_MS;
    this.timer = setInterval(() => {
      void this.sample();
    }, SAMPLE_INTERVAL_MS);
    this.timer.unref?.();
  }

  async sample(): Promise<void> {
    // 先检查期限，挂住的查询也不能让 timer 永远存活。
    if (!this.active() || this.busy || !this.paths.size) return;
    this.busy = true;
    try {
      for (const [path, entry] of [...this.paths]) {
        if (!this.active()) return;
        await this.read(path, entry, false);
      }
      if (this.active()) this.onSample?.(this.snapshot());
    } catch {
      // 周期通知是独立旁路，接收方异常不能变成 Host 的未处理拒绝。
    } finally {
      this.busy = false;
    }
  }

  private async read(path: string, entry: Registration, initial: boolean): Promise<void> {
    if (!this.probe) return;
    try {
      const { scope: device, availableBytes } = await this.probe(path);
      if (!this.active()) return;
      if (!device || !Number.isSafeInteger(availableBytes) || availableBytes < 0) {
        throw new Error("Invalid disk sample");
      }
      if (entry.scope.device !== device) {
        // 路径持有卷引用而非反过来；一条路径换卷时，其他别名仍保留原卷历史。
        const shared = [...this.paths.values()].find((other) => other.scope.device === device);
        entry.scope = shared?.scope ?? newScope(device, initial && !entry.sealed ? availableBytes : null);
      }
      const { baseline, summary } = entry.scope;
      summary.minAvailableBytes = Math.min(summary.minAvailableBytes ?? availableBytes, availableBytes);
      summary.sampledAt = Date.now();
      if (baseline !== null) {
        summary.observedAvailableDropPeakBytes = Math.max(0, baseline - summary.minAvailableBytes);
      }
    } catch {
      if (this.active() && entry.scope.summary.quality === "complete") {
        entry.scope.summary.quality = "partial";
      }
    }
  }

  snapshot(): StartupDiskSummary[] {
    const summaries = this.terminal ?? new Set(Array.from(this.paths.values(), (entry) => entry.scope.summary));
    return Array.from(summaries, (summary) => ({ ...summary }));
  }

  stop(): void {
    if (!this.probe) return;
    this.probe = undefined;
    this.onSample = undefined;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.terminal = this.snapshot();
    if (performance.now() >= this.expiresAt) {
      for (const summary of this.terminal) {
        if (summary.quality === "complete") summary.quality = "partial";
      }
    }
    this.paths.clear();
  }
}
