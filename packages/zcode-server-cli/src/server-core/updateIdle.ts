import type { CancellationToken, IChannelServer } from "@zcode/rpc";
import { z } from "zod";
import { CORE_STOP_GRACE_TIMEOUT_MS } from "../contracts.js";

// 仅用于父子进程的增量握手，不修改公开 control、ready 或持久化 status 的协议。
const updateRequest = z.object({
  generation: z.number().int().nonnegative(),
  requestId: z.string().min(1),
});
const updateCommand = updateRequest.extend({
  command: z.enum(["probe-update-idle", "cancel-update-idle", "shutdown-if-idle"]),
  // 旧版只认识一次探测，严格解析会拒绝新请求，不能误把旧证明当成条件停机支持。
  conditional: z.literal(true).optional(),
}).strict();
export const updateIdleResult = updateRequest.extend({
  type: z.literal("update-idle-result"),
  idle: z.boolean(),
}).strict();

/** 每个 Core 一个门，所有 WS 共用。只拥有 RPC 准入，不推导或缓存 CLI 空闲状态。 */
export class CoreUpdateGate {
  private activeCalls = 0;
  private revision = 0;
  private reservation?: {
    requestId: string;
    revision: number;
    expires: NodeJS.Timeout;
    phase: "probing" | "held" | "committing";
  };
  private closing = false;
  private drained?: () => void;
  private cleanupFailure?: Error;

  constructor(
    private readonly probeWorker: () => Promise<boolean>,
    private readonly busy: () => boolean,
  ) {}

  activityChanged(): void {
    this.revision++;
  }

  async run<T>(call: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("fault.host.draining");
    if (this.reservation) throw new Error("Source Server is updating");
    return this.track(call);
  }

  private async track<T>(call: () => Promise<T>): Promise<T> {
    this.activeCalls++;
    try {
      return await call();
    } finally {
      if (--this.activeCalls === 0) this.drained?.();
    }
  }

  // 断线必须立即撤销写权，不能被预约挡住。异步注销仍在使用 Agent，未结算前不能认空闲。
  detach(dispose: () => Promise<void>): void {
    this.activityChanged();
    void this.track(async () => {
      try {
        await dispose();
      } catch (cause) {
        this.cleanupFailure ??= new Error("Source Server connection cleanup failed", { cause });
      }
    });
  }

  beginClosing(): void {
    this.closing = true;
    if (this.reservation) this.cancel(this.reservation.requestId);
  }

  async drain(): Promise<void> {
    this.beginClosing();
    if (this.activeCalls) await new Promise<void>((resolve) => { this.drained = resolve; });
    if (this.cleanupFailure) throw this.cleanupFailure;
  }

  guard(server: IChannelServer): IChannelServer {
    return {
      registerChannel: (name, channel) => server.registerChannel(name, {
        call: <T>(ctx: string, command: string, arg?: unknown, token?: CancellationToken) =>
          this.run(() => channel.call<T>(ctx, command, arg, token)),
        // 保留观察者收尾及反向响应，不能为取证主动断开连接。
        listen: channel.listen.bind(channel),
      }),
      ready: () => server.ready?.(),
    };
  }

  private canProbe(revision: number): boolean {
    return !this.closing && !this.cleanupFailure && !this.activeCalls &&
      this.revision === revision && !this.busy();
  }

  async acquire(requestId: string): Promise<boolean> {
    if (this.reservation || this.closing || this.activeCalls) return false;
    // 撤销帧也可能发不出去。过期只撤销准入预约，绝不据此认定 Worker 空闲或停止进程。
    const expires = setTimeout(() => {
      if (this.reservation === held) this.cancel(requestId);
    }, CORE_STOP_GRACE_TIMEOUT_MS);
    expires.unref();
    const held: NonNullable<CoreUpdateGate["reservation"]> = {
      requestId, revision: this.revision, expires, phase: "probing",
    };
    this.reservation = held;
    try {
      if (!this.canProbe(held.revision) || (await this.probeWorker()) !== true ||
          this.reservation !== held || !this.canProbe(held.revision)) return false;
      held.phase = "held";
      return true;
    } catch {
      return false;
    } finally {
      if (this.reservation === held && held.phase === "probing") this.cancel(requestId);
    }
  }

  cancel(requestId: string): void {
    if (this.reservation?.requestId !== requestId) return;
    clearTimeout(this.reservation.expires);
    this.reservation = undefined;
  }

  async handle(
    raw: unknown,
    generation: number,
    send: (message: unknown) => Promise<void>,
    shutdown?: () => void,
  ): Promise<void> {
    const parsed = updateCommand.safeParse(raw);
    if (!parsed.success || parsed.data.generation !== generation || this.closing) return;
    const { command, requestId } = parsed.data;
    if (command === "cancel-update-idle") {
      this.cancel(requestId);
      return;
    }
    let idle = false;
    if (command === "shutdown-if-idle") {
      const held = this.reservation;
      if (held?.requestId === requestId && held.phase === "held" && shutdown) {
        held.phase = "committing";
        // 第一次肯定回执到停机之间，后台任务不必经过 WS 就能启动。只由本代 Worker 再次裁决。
        const confirmed = this.canProbe(held.revision) && await this.probeWorker().catch(() => false);
        if (confirmed === true && this.reservation === held && this.canProbe(held.revision)) {
          this.beginClosing();
          shutdown();
          return;
        }
        if (this.reservation === held) this.cancel(requestId);
      }
    } else {
      idle = await this.acquire(requestId);
    }
    try {
      await send({ type: "update-idle-result", generation, requestId, idle } satisfies z.infer<typeof updateIdleResult>);
    } catch (error) {
      if (idle) this.cancel(requestId);
      throw error;
    }
  }
}
