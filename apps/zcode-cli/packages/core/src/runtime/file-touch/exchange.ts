import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, realpath, rm, watch } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import { atomicWritePrivateTextFile, isPathWithin } from "@zcode/shared/node";
import { z } from "zod";
import type { SessionId } from "@zcode/contracts";
import type { FileTouchMutation } from "./index.js";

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

export interface FileTouchWorkspace {
  workspaceDirectory: string;
  workspaceIdentity?: string;
  workspacePath?: string;
  remoteSessionId?: string;
  exchangeRoot?: string;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalized(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function exchangeRoot(workspace: FileTouchWorkspace): string {
  const base = process.env.ZCODE_DATA_BASE_DIR?.trim() || process.env.HOME?.trim() || homedir();
  return resolve(workspace.exchangeRoot ?? join(base, ".zcode", "v2", "file-touch-v1"));
}

/** 磁盘已按执行端数据根隔离；进程内复用也必须区分它，不能借用另一根的监听和目标。 */
export function bindingKey(workspace: FileTouchWorkspace): string {
  return JSON.stringify([normalized(exchangeRoot(workspace)), scopeKey(workspace)]);
}

function scopeKey(workspace: FileTouchWorkspace): string {
  const root = normalized(resolve(workspace.workspaceDirectory));
  return hash(JSON.stringify([
    workspace.workspaceIdentity?.trim() || normalized(resolve(workspace.workspacePath || root)),
    root,
    workspace.remoteSessionId?.trim() || null,
  ]));
}

export function pathKey(path: string): string {
  return hash(normalized(path));
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

// 删除后文件/父目录可能已不存在。只解析最近存在的祖先；悬空链接的 realpath 必须失败，不能当成普通缺失路径。
async function canonicalPath(absolute: string): Promise<string> {
  let ancestor = absolute;
  while (!(await statIfPresent(ancestor))) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("File touch has no accessible ancestor");
    ancestor = parent;
  }
  return resolve(await realpath(ancestor), relative(ancestor, absolute));
}

/** 只接受本机已有的候选路径。绝不把对端输入当成路径交给文件系统或权限服务。 */
export async function authorizePath(
  workspace: FileTouchWorkspace,
  path: string,
  canRead: (paths: readonly string[]) => Promise<boolean>,
  executionRoot?: string,
): Promise<{ path: string; key: string } | undefined> {
  // 直接使用绑定索引时也不能拿缺失的远端身份回退到本地同名目录。
  const identity = workspace.workspaceIdentity?.trim();
  const connection = workspace.remoteSessionId?.trim();
  if ((connection && !identity) || (!connection && isRemoteWorkspaceIdentity(identity ?? ""))) return;
  const root = resolve(workspace.workspaceDirectory);
  const execution = resolve(executionRoot ?? root);
  const absolute = resolve(root, path);
  if (!isPathWithin(root, absolute) || !isPathWithin(execution, absolute)) return;
  const [actualRoot, actualExecution, actual] = await Promise.all([
    realpath(root), realpath(execution), canonicalPath(absolute),
  ]);
  if (!isPathWithin(actualRoot, actual) || !isPathWithin(actualExecution, actual)) return;
  const localPath = relative(actualRoot, actual).split(sep).join("/");
  // 最终 realpath 和字面路径都可能在父仓，途中的目录链接却穿过了另一棵 worktree。
  const parents = new Set<string>();
  for (const [boundary, candidate] of [[root, absolute], [actualRoot, actual]] as const) {
    if (normalized(relative(boundary, candidate)).split(sep).includes(".git")) return;
    for (let parent = dirname(candidate); isPathWithin(boundary, parent); parent = dirname(parent)) {
      parents.add(parent);
    }
  }
  for (let parent = dirname(absolute); isPathWithin(root, parent); parent = dirname(parent)) {
    if (!(await statIfPresent(parent))?.isSymbolicLink()) continue;
    const destination = await realpath(parent);
    if (destination !== actualRoot && !isPathWithin(actualRoot, destination)) return;
    if (isPathWithin(execution, parent) && destination !== actualExecution && !isPathWithin(actualExecution, destination)) return;
    if (normalized(relative(actualRoot, destination)).split(sep).includes(".git")) return;
    for (let dir = destination; isPathWithin(actualRoot, dir); dir = dirname(dir)) parents.add(dir);
  }
  for (const parent of parents) if (await statIfPresent(join(parent, ".git"))) return;
  const forms = new Set([path, absolute, actual, localPath, relative(root, absolute), relative(execution, absolute)]);
  if (!(await canRead([...forms]))) return;
  // 注册时不做 IO；在已授权路径上绑定物理根。普通根沿用 v1 摘要，链接改指后不能复用旧编辑代。
  const key = normalized(root) === normalized(actualRoot)
    ? pathKey(localPath)
    : hash(JSON.stringify([normalized(actualRoot), normalized(localPath)]));
  return { path: localPath, key };
}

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
  private publishing = 0;
  private starting?: Promise<void>;
  private sweep?: ReturnType<typeof setInterval>;

  constructor(workspace: FileTouchWorkspace, private readonly hooks: ExchangeHooks) {
    this.scope = scopeKey(workspace);
    this.directory = join(exchangeRoot(workspace), this.scope);
  }

  /** 本地 Read 只订阅，不生成任何磁盘信号。 */
  observe(): Promise<void> {
    this.starting ??= this.start().catch((error) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }

  async publish(
    author: { sessionId: SessionId; parentSessionId?: SessionId; origin: string },
    mutation: FileTouchMutation & { key: string },
    at: number,
    current: () => boolean,
  ): Promise<void> {
    await this.observe();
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
    const written: string[] = [];
    try {
      for (let offset = 0; offset < Math.max(1, rangeCount); offset += MAX_RANGES) {
        if (this.closed.signal.aborted || !current()) {
          await this.removeWritten(written);
          return;
        }
        const name = `${Math.floor(at)}-${key}-${randomUUID()}.json`;
        const signal = signalSchema.parse({
          version: 1, origin: author.origin, scope: this.scope, pathKey: key, at,
          sessionId: author.sessionId, parentSessionId: author.parentSessionId,
          toolName: ["Edit", "Write", "ApplyPatch"].includes(mutation.toolName) ? mutation.toolName : "FileMutation",
          ranges: mutation.ranges.slice(offset, offset + MAX_RANGES),
        });
        // 监听可能先于 rename 的 await 返回；提前登记，避免本机回声覆盖同进程的 intent。
        this.publishing--;
        this.published.set(name, at);
        written.push(name);
        // rename 是单个信号的提交点。最后一片提交后即使来源退出，也不能撤回已可见的事实。
        await atomicWritePrivateTextFile(join(this.directory, name), JSON.stringify(signal), undefined, async () => {
          if (this.closed.signal.aborted || !current()) throw new Error("File touch registration expired");
        });
      }
    } catch (error) {
      await this.removeWritten(written);
      throw error;
    } finally {
      this.publishing -= signalCount - written.length;
    }
  }

  private prunePublished(now: number): void {
    const cutoff = now - FILE_TOUCH_TTL_MS;
    for (const [name, at] of this.published) if (at <= cutoff) this.published.delete(name);
  }

  private async removeWritten(names: readonly string[]): Promise<void> {
    await Promise.all(names.map(async (name) => {
      this.published.delete(name);
      await rm(join(this.directory, name), { force: true }).catch(() => undefined);
    }));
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
    let scanning = false;
    this.sweep = setInterval(() => {
      this.hooks.expire();
      if (scanning) return;
      scanning = true;
      void this.scan().catch(this.hooks.failure).finally(() => { scanning = false; });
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

  private async scan(): Promise<void> {
    if (this.closed.signal.aborted) return;
    const now = this.hooks.now();
    const cutoff = now - FILE_TOUCH_TTL_MS;
    this.prunePublished(now);
    for (const [name, at] of this.seen) if (at <= cutoff) this.seen.delete(name);
    const directory = await opendir(this.directory);
    let scanned = 0;
    try {
      for await (const entry of directory) {
        if (this.closed.signal.aborted || scanned++ >= MAX_SCAN_ENTRIES) return;
        const name = entry.name;
        const temp = ABANDONED_TEMP.exec(name);
        if (temp && Number(temp[1]) <= cutoff) {
          await rm(join(this.directory, name), { force: true }).catch(this.hooks.failure);
        } else {
          await this.consume(name).catch(this.hooks.failure);
        }
      }
    } finally {
      await directory.close().catch(() => undefined);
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
    if (at > this.hooks.now() + MAX_CLOCK_SKEW_MS || !this.hooks.interested(key)) return;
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
        if (signal.scope !== this.scope || signal.pathKey !== key || Math.floor(signal.at) !== at) return;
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
