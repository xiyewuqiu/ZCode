import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, rm, watch } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { z } from "zod";
import type { SessionId } from "@zcode/contracts";
import type { FileTouchMutation, FileTouchWorkspace } from "./contract.types.js";
import { exchangeRoot, missing, scopeKey } from "./workspace.js";

export const FILE_TOUCH_TTL_MS = 15 * 60_000;
const MAX_SIGNAL_BYTES = 16 * 1024;
const MAX_RANGES = 128;
const MAX_SHARED_RANGES = 4_096;
// 不能等一整个 TTL 才补扫，漏掉的 watch 事件到那时已过期。
const SWEEP_INTERVAL_MS = FILE_TOUCH_TTL_MS / 3;
// 单笔工具结果最多发布固定数量的不可变记录；超出时宁可只保留本地事实，也不截断成错误的范围。
const MAX_PUBLISHED_SIGNALS = 4_096;
const MAX_SEEN_SIGNALS = 4_096;
const MAX_SCAN_ENTRIES = 4_096;
const MAX_CLOCK_SKEW_MS = 1_000;
const PRIVATE_DIRECTORY = 0o700;
const OTHER_PERMISSIONS = 0o077;
const SIGNAL_NAME = /^(\d{1,16})-([a-f0-9]{64})-[a-f0-9-]{36}\.json$/u;
const ABANDONED_TEMP = /^\.(\d{1,16})-[a-f0-9]{64}-[a-f0-9-]{36}\.json\.\d+\.\d+\.[a-f0-9]+\.tmp$/u;
const id = z.string().regex(/^[\w.:-]{1,192}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const line = z.number().int().positive();
const signalSchema = z.strictObject({
  version: z.literal(1),
  origin: z.uuid(),
  scope: digest,
  pathKey: digest,
  sessionId: id,
  parentSessionId: id.optional(),
  at: z.number().positive(),
  toolName: z.enum(["Edit", "Write", "ApplyPatch", "FileMutation"]),
  ranges: z.array(z.strictObject({ start: line, end: line }).refine((r) => r.start <= r.end)).max(MAX_RANGES),
});
export type FileTouchSignal = z.infer<typeof signalSchema>;

async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { mode: PRIVATE_DIRECTORY, recursive: true });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (process.geteuid &&
      (stat.uid !== process.geteuid() || (stat.mode & OTHER_PERMISSIONS) !== 0))) {
    throw new Error("File touch directory is not private");
  }
}

interface ExchangeHooks {
  now(): number;
  admitting(): boolean;
  interested(key: string): boolean;
  receive(signal: FileTouchSignal): void;
  expire(): void;
  failure(error: unknown): void;
}

/** 每个索引有独立监听，来源编号属于注册代；没有跨进程共享的 read-modify-write 文件。 */
export class FileTouchExchange {
  private readonly scope: string;
  private readonly directory: string;
  private readonly closed = new AbortController();
  private readonly seen = new Map<string, number>();
  private readonly published = new Map<string, number>();
  private readonly reading = new Map<string, Promise<void>>();
  private readonly deferred = new Set<string>();
  private cursor?: Awaited<ReturnType<typeof opendir>>;
  private scanning?: Promise<void>;
  private publishing = 0;
  private starting?: Promise<void>;
  private sweep?: ReturnType<typeof setInterval>;

  constructor(workspace: FileTouchWorkspace, private readonly hooks: ExchangeHooks) {
    this.scope = scopeKey(workspace);
    this.directory = join(exchangeRoot(workspace), this.scope);
  }

  /** 本地 Read 只订阅，不生成任何磁盘信号。 */
  async observe(): Promise<void> {
    if (this.closed.signal.aborted) return;
    this.starting ??= this.start().catch((error) => {
      this.starting = undefined;
      throw error;
    });
    await this.starting;
    // watch 可能早于本地授权返回。此前只暂存文件名，绝不按未授权的摘要打开对端文件。
    for (const name of [...this.deferred]) {
      this.deferred.delete(name);
      await this.consume(name).catch(this.hooks.failure);
    }
  }

  async publish(
    author: { sessionId: SessionId; parentSessionId?: SessionId; origin: string },
    mutation: FileTouchMutation & { key: string },
    at: number,
    current: () => boolean,
  ): Promise<void> {
    await (this.starting ?? this.observe());
    if (this.closed.signal.aborted || !current()) return;
    // 上限只管向外广播；本地仍保留完整区间，并且能监听其它进程的后续改动。
    const rangeCount = mutation.ranges.length;
    if (rangeCount > MAX_SHARED_RANGES) return;
    const signalCount = Math.max(1, Math.ceil(rangeCount / MAX_RANGES));
    this.prunePublished(this.hooks.now());
    if (signalCount > MAX_PUBLISHED_SIGNALS ||
        this.published.size + this.publishing + signalCount > MAX_PUBLISHED_SIGNALS) return;
    this.publishing += signalCount;
    const { key } = mutation;
    let remaining = signalCount;
    try {
      for (let offset = 0; offset < Math.max(1, rangeCount); offset += MAX_RANGES) {
        if (this.closed.signal.aborted || !current()) return;
        const name = `${Math.floor(at)}-${key}-${randomUUID()}.json`;
        const signal = signalSchema.parse({
          version: 1, origin: author.origin, scope: this.scope, pathKey: key, at,
          sessionId: author.sessionId, parentSessionId: author.parentSessionId,
          toolName: ["Edit", "Write", "ApplyPatch"].includes(mutation.toolName) ? mutation.toolName : "FileMutation",
          ranges: mutation.ranges.slice(offset, offset + MAX_RANGES),
        });
        // 监听可能先于 rename 的 await 返回；提前登记，避免本机回声覆盖同进程的 intent。
        this.publishing--;
        remaining--;
        this.published.set(name, at);
        // 修复原因（2026-12-27）：每片 rename 均是独立提交，后续失败不能撤回已被其它 CLI 观察的片。
        try {
          await atomicWritePrivateTextFile(join(this.directory, name), JSON.stringify(signal), undefined, async () => {
            if (this.closed.signal.aborted || !current()) throw new Error("File touch registration expired");
          });
        } catch (error) {
          this.published.delete(name);
          throw error;
        }
      }
    } finally {
      this.publishing -= remaining;
    }
  }

  private prunePublished(now: number): void {
    const cutoff = now - FILE_TOUCH_TTL_MS;
    for (const [name, at] of this.published) if (at <= cutoff) this.published.delete(name);
  }

  async synchronize(): Promise<void> {
    if (!this.starting) return;
    await this.starting;
    await this.scan();
  }

  dispose(): void {
    this.closed.abort();
    if (this.sweep) clearInterval(this.sweep);
    this.seen.clear();
    this.published.clear();
    this.deferred.clear();
    if (!this.scanning) void this.closeCursor().catch(this.hooks.failure);
  }

  private async closeCursor(): Promise<void> {
    const cursor = this.cursor;
    this.cursor = undefined;
    await cursor?.close();
  }

  private async start(): Promise<void> {
    await privateDirectory(dirname(this.directory));
    await privateDirectory(this.directory);
    if (this.closed.signal.aborted) return;
    // 先订阅再补扫：两者交错时由文件名合并，并且不把启动前的事实当作新编辑。
    // watch 不可用时仍保留有界补扫；只读订阅者不一定会有下一次工具结算来重启监听。
    void this.listen().catch((error) => {
      if (!this.closed.signal.aborted) this.hooks.failure(error);
    });
    this.sweep = setInterval(() => {
      if (this.scanning) return;
      // 先清到期文件再释放空闲监听，不能最后一代过期时把自己的回收任务也中断。
      void this.scan().catch(this.hooks.failure).finally(() => {
        if (!this.closed.signal.aborted) this.hooks.expire();
      });
    }, SWEEP_INTERVAL_MS);
    this.sweep.unref();
    await this.scan().catch(this.hooks.failure);
  }

  private async listen(): Promise<void> {
    const changes = watch(this.directory, { persistent: false, signal: this.closed.signal });
    for await (const event of changes) {
      if (this.closed.signal.aborted) break;
      if (event.filename) await this.consume(event.filename).catch(this.hooks.failure);
      else await this.scan().catch(this.hooks.failure);
    }
  }

  private scan(): Promise<void> {
    // 同一目录只允许一个续读者，满页后保留位置；下次不能永远从同一批活跃文件开始。
    this.scanning ??= this.scanPage().finally(async () => {
      this.scanning = undefined;
      if (this.closed.signal.aborted) await this.closeCursor();
    });
    return this.scanning;
  }

  private async scanPage(): Promise<void> {
    if (this.closed.signal.aborted) return;
    const now = this.hooks.now();
    const cutoff = now - FILE_TOUCH_TTL_MS;
    this.prunePublished(now);
    for (const [name, at] of this.seen) if (at <= cutoff) this.seen.delete(name);
    for (const name of this.deferred) {
      if (!this.hooks.admitting() || Number(SIGNAL_NAME.exec(name)?.[1]) <= cutoff) this.deferred.delete(name);
    }
    const directory = this.cursor ??= await opendir(this.directory);
    try {
      for (let scanned = 0; scanned < MAX_SCAN_ENTRIES && !this.closed.signal.aborted; scanned++) {
        const entry = await directory.read();
        if (!entry) {
          await this.closeCursor();
          return;
        }
        const name = entry.name;
        const temp = ABANDONED_TEMP.exec(name);
        if (temp && Number(temp[1]) <= cutoff) {
          await rm(join(this.directory, name), { force: true }).catch(this.hooks.failure);
        } else {
          await this.consume(name).catch(this.hooks.failure);
        }
      }
    } catch (error) {
      await this.closeCursor();
      throw error;
    }
  }

  private async consume(name: string): Promise<void> {
    const match = SIGNAL_NAME.exec(name);
    if (!match || this.closed.signal.aborted || this.seen.has(name) || this.published.has(name)) return;
    const at = Number(match[1]);
    const key = match[2]!;
    if (at <= this.hooks.now() - FILE_TOUCH_TTL_MS) {
      await rm(join(this.directory, name), { force: true });
      return;
    }
    if (at > this.hooks.now() + MAX_CLOCK_SKEW_MS) return;
    if (!this.hooks.interested(key)) {
      if (this.hooks.admitting() && this.deferred.size < MAX_SEEN_SIGNALS) this.deferred.add(name);
      return;
    }
    this.deferred.delete(name);
    const pending = this.reading.get(name);
    if (pending) return pending;
    // watch 与多个补扫可能并行；在途读取也占名额，但同名调用必须等同一份结果。
    if (this.seen.size + this.reading.size >= MAX_SEEN_SIGNALS) return;
    const read = this.read(name, at, key).finally(() => this.reading.delete(name));
    this.reading.set(name, read);
    return read;
  }

  private async read(name: string, at: number, key: string): Promise<void> {
    const path = join(this.directory, name);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.size > MAX_SIGNAL_BYTES || (process.geteuid &&
          (stat.uid !== process.geteuid() || (stat.mode & OTHER_PERMISSIONS) !== 0))) {
        this.seen.set(name, at);
        return;
      }
      const file = await open(path, "r");
      try {
        // 原子 rename 后文件不会继续写，但一次 read 仍可能短读；循环读完再解析，避免把短读永久丢弃。
        const buffer = Buffer.alloc(stat.size + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, null);
          if (result.bytesRead === 0) break;
          bytesRead += result.bytesRead;
        }
        if (bytesRead !== stat.size || this.closed.signal.aborted) return;
        // 文件名不可复用，读到完整字节后先记账；损坏记录也不能在每次补扫中重复占 CPU。
        this.seen.set(name, at);
        const signal = signalSchema.parse(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
        // 修复原因（2026-12-27）：文件名只含整毫秒，读取期间还可能到期或失去本地兴趣，交接前复核原值。
        const now = this.hooks.now();
        if (signal.scope !== this.scope || signal.pathKey !== key || Math.floor(signal.at) !== at ||
            signal.at <= now - FILE_TOUCH_TTL_MS || signal.at > now + MAX_CLOCK_SKEW_MS || !this.hooks.interested(key)) return;
        this.hooks.receive(signal);
      } finally {
        await file.close();
      }
    } catch (error) {
      // 多个 CLI 同时清理到期信号时，另一方先移除是正常的。
      if (!missing(error)) throw error;
    }
  }
}
