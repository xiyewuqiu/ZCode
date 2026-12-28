/* eslint-disable max-lines -- Source Server transport 在同一适配器内汇合安装、daemon、channel 与 target 生命周期，继续拆分会割裂取消边界。 */
import { randomUUID } from "node:crypto";
import { Duplex } from "node:stream";
import {
  isPublicZCodeErrorCode,
  normalizeRemoteConnectionError,
  normalizeRemoteAssetInstallMode,
  sourceServerInstallProgressSchema,
  type SourceServerInstallProgress,
  type PublicZCodeErrorCode,
  type RemoteTarget,
} from "@zcode/shared";
import { destroyStdioStream, type IRemoteBackend } from "@zcode/server/remote/backend.js";
import { createRemoteBackend } from "@zcode/server/remote/create-backend.js";
import { detectRemoteTarTool } from "@zcode/server/remote/remoteAssetPreflight.js";
import {
  probeSourceServer,
  SourceServerProbeEnvironmentError,
} from "@zcode/server/source-server/sourceServerProbe.js";
import {
  assertSourceServerGeneration,
  assertSourceServerIdentity,
  createSourceServerGenerationBinding,
  type SourceServerGenerationBinding,
} from "@zcode/server/source-server/sourceServerAuthority.js";
import { buildSourceServerReleaseDownloadCommand } from "@zcode/server/source-server/sourceServerReleaseDownload.js";
import {
  bindCommandLifetime,
  collectCommand,
  duplexFromStdio,
  quoteShellArg,
  readLastJsonLine,
  throwIfAborted,
  type RemoteExecResult,
} from "@zcode/server/source-server/sourceServerTransportRuntime.js";

export type { RemoteExecResult } from "@zcode/server/source-server/sourceServerTransportRuntime.js";

export interface SourceServerProbeResult {
  platform: string;
  arch: string;
  installed: boolean;
  installPath?: string;
  installedVersion?: string;
  installedArchiveSha256?: string;
  /** 当前 release 由显式降级安装时，被替换的版本。 */
  downgradedFrom?: string;
  daemonStatus?: Record<string, unknown> & { state: string; port?: number };
}

export interface SourceServerProbeOptions {
  includeReleaseIdentity?: boolean;
}

export interface SourceServerIngressInfo {
  port: number;
  ingressToken: string;
  /** 物理 Source transport generation；旧 generation 的 ingress 永远不能复用。 */
  generation: number;
  /** 端口取自 probe 读到的 status.json 快照，本次没有执行 serve --daemon。 */
  reusedProbeStatus?: true;
}

export interface ServerReleaseAsset {
  localArchivePath?: string;
  target: string;
  version: string;
  sha256: string;
  sizeBytes: number;
  urls: string[];
}

export interface TransportContext {
  signal?: AbortSignal;
  /** 只作为已认证 Source identity 的约束，绝不作为 identity 来源。 */
  sourceServerId?: string;
  /** 只允许操作调用方明确指定的当前物理 generation。 */
  generation?: number;
  onLog?: (event: {
    phase: string;
    message: string;
    progress?: number;
    level?: "info" | "warn" | "error";
  }) => void;
}

export interface SourceServerInstallOrUpdateOptions {
  force?: boolean;
  /** 用户已确认把远端切换到更旧版本；方向由远端 CLI 按真实 current 判定。 */
  allowDowngrade?: boolean;
}

export interface SourceServerEnsureDaemonOptions {
  observedStatus?: SourceServerProbeResult["daemonStatus"];
}

export class SourceServerTransportOperationError extends Error {
  public constructor(
    message: string,
    public readonly code: PublicZCodeErrorCode,
    public readonly retryable?: boolean,
  ) {
    super(message);
    this.name = "SourceServerTransportOperationError";
  }
}

/**
 * 远端 Server CLI `--json` 失败输出 `{ok:false,error,code?,retryable?}`（写在 stdout）。
 * 公开错误码必须原样保留给 Host/UI 分类，不能只取 error 文本。
 */
function createServerCommandError(result: RemoteExecResult, fallbackMessage: string): Error {
  let response: Record<string, unknown>;
  try {
    response = readLastJsonLine(result.stdout);
  } catch {
    return new Error(result.stderr.trim() || fallbackMessage);
  }
  // 修复原因（2026-12-27）：daemon 失败也要保留停止自动恢复的明确裁决，不能让 stderr 警告或未知码覆盖它。
  const message = (typeof response.error === "string" && response.error.trim()) ||
    result.stderr.trim() || fallbackMessage;
  const retryable = typeof response.retryable === "boolean" ? response.retryable : undefined;
  if (isPublicZCodeErrorCode(response.code)) {
    return new SourceServerTransportOperationError(message, response.code, retryable);
  }
  return Object.assign(new Error(message), { retryable });
}

/** 读取远端 Server CLI `--json` 命令的最终 JSON；非零退出按 {@link createServerCommandError} 失败。 */
export function readServerCommandResult(
  result: RemoteExecResult,
  fallbackMessage: string,
): Record<string, unknown> {
  if (result.exitCode !== 0) throw createServerCommandError(result, fallbackMessage);
  return readLastJsonLine(result.stdout);
}

export type SourceServerFileTransfer = Pick<IRemoteBackend, "exec" | "upload"> & {
  /** 原 ingress 与在线 owner 的合并信号；转交结果时仍须复核，不按 target 重新查找。 */
  readonly signal: AbortSignal;
};

export interface SourceServerTransportAdapter {
  readonly kind: "ssh" | "wsl" | "docker";
  /** Host 附件暂存复用当前 target 的 transport，不创建另一条远程连接。 */
  createFileTransfer(target: RemoteTarget, ownerSignal: AbortSignal): SourceServerFileTransfer;
  /** 取消单个连接目标的底层 transport，防止超时 flight 迟到注册为在线 Source。 */
  cancel?(target: RemoteTarget): void;
  probe(
    target: RemoteTarget,
    context: TransportContext,
    options?: SourceServerProbeOptions,
  ): Promise<SourceServerProbeResult>;
  installOrUpdate(
    target: RemoteTarget,
    release: ServerReleaseAsset,
    context: TransportContext,
    options?: SourceServerInstallOrUpdateOptions,
  ): Promise<void>;
  ensureDaemon(
    target: RemoteTarget,
    context: TransportContext,
    options?: SourceServerEnsureDaemonOptions,
  ): Promise<SourceServerIngressInfo>;
  openChannel(
    target: RemoteTarget,
    ingress: SourceServerIngressInfo,
    context: TransportContext,
  ): Promise<Duplex>;
  /** 把已认证 server-info.serverId 绑定到当前 ingress；不从 target/path/hostname 推导 identity。 */
  bindAuthenticatedSourceServer?(
    target: RemoteTarget,
    ingress: SourceServerIngressInfo,
    sourceServerId: string,
  ): SourceServerGenerationBinding;
  exec(target: RemoteTarget, argv: string[], context: TransportContext): Promise<RemoteExecResult>;
  dispose?(): void;
}

export interface CreateSourceServerTransportAdapterOptions {
  createBackend?: (target: RemoteTarget) => Promise<IRemoteBackend>;
}

const SERVER_ROOT_READ_PATH = "~/.zcode/server";
const SERVER_ROOT_SHELL = '"$HOME/.zcode/server"';
const SERVER_BIN_SHELL = '"$HOME/.zcode/server/bin/zcode"';
const STALE_BOOTSTRAP_AGE_MS = 30 * 60 * 1_000;
const INSTALL_PROGRESS_MESSAGES: Record<SourceServerInstallProgress["phase"], string> = {
  "verify-archive": "Verifying Source Server archive",
  extract: "Extracting Source Server files",
  verify: "Verifying Source Server files",
  restart: "Restarting Source Server",
};

type DirectChannelBackend = IRemoteBackend & {
  openDirectTcpChannel?: (port: number, signal?: AbortSignal) => Promise<Duplex>;
};

interface BackendLease {
  ready: Promise<IRemoteBackend>;
  controller: AbortController;
  opening?: AbortController;
  openingGeneration?: number;
  nextGeneration: number;
  activeIngress?: SourceServerIngressInfo;
  sourceServerId?: string;
  waiters: number;
  acquired: boolean;
  disconnect?: { dispose(): void };
}

function staleChannelGeneration(): SourceServerTransportOperationError {
  return new SourceServerTransportOperationError(
    "Source Server channel generation is unavailable",
    "remote-connection-canceled",
    false,
  );
}

function abortTransportError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return Object.assign(new Error("Source Server transport operation was canceled"), {
    name: "AbortError",
  });
}

// 失联时 forwardOut、代理启动和命令流不保证还有 completion。只中止当前调用的等待，
// 不把一次打开请求的 signal 绑到已经交给 Manager 的在线通道上；迟到的流交给调用方销毁。
async function waitForTransport<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  onLateValue?: (value: T) => void,
): Promise<T> {
  let rejectAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(abortTransportError(signal));
    if (signal.aborted) rejectAbort();
    else signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    const value = await Promise.race([operation, aborted]);
    if (signal.aborted) throw abortTransportError(signal);
    return value;
  } finally {
    signal.removeEventListener("abort", rejectAbort);
    // resolve 与 abort 在同一轮微任务交错时也只有这一处回收未移交的结果。
    if (signal.aborted && onLateValue) {
      void operation.then(onLateValue, () => {}).catch(() => {
        console.warn("[source-server] Failed to release a canceled transport result");
      });
    }
  }
}

async function runCommand(
  backend: IRemoteBackend,
  signal: AbortSignal,
  command: string,
  onLine?: (line: string) => void,
): Promise<RemoteExecResult> {
  // exec 本身也可能永不返回；拿到流之前由开流者回收，之后由 collectCommand 接管。
  signal.throwIfAborted();
  const stream = await waitForTransport(backend.exec(command, signal), signal, destroyStdioStream);
  return collectCommand(stream, onLine, signal);
}

class BackendSourceServerTransportAdapter implements SourceServerTransportAdapter {
  // Manager 按 target 对象移交和释放恢复意图。相同环境的独立 probe、更新和重连
  // 不能共用 lease，否则一次性操作的 finally 会撤销仍在线的 sibling，甚至复用旧认证。
  private readonly backends = new Map<RemoteTarget, BackendLease>();
  private readonly ingressLeases = new WeakMap<
    SourceServerIngressInfo,
    { lease: BackendLease; signal: AbortSignal; binding?: SourceServerGenerationBinding }
  >();
  private disposed = false;

  public constructor(
    public readonly kind: "ssh" | "wsl" | "docker",
    private readonly createBackend: (target: RemoteTarget) => Promise<IRemoteBackend>,
  ) {}

  private assertActiveIngress(
    target: RemoteTarget,
    lease: BackendLease,
    ingress: SourceServerIngressInfo,
  ): void {
    const issued = this.ingressLeases.get(ingress);
    if (
      !issued ||
      issued.lease !== lease ||
      this.backends.get(target) !== lease ||
      lease.activeIngress !== ingress ||
      lease.openingGeneration !== ingress.generation ||
      lease.controller.signal.aborted ||
      lease.opening?.signal.aborted ||
      issued.signal.aborted
    ) {
      throw staleChannelGeneration();
    }
  }

  private assertCurrentOpening(
    target: RemoteTarget,
    lease: BackendLease,
    opening: AbortController,
    generation: number,
    signal: AbortSignal,
  ): void {
    signal.throwIfAborted();
    if (
      this.backends.get(target) !== lease ||
      lease.opening !== opening ||
      lease.openingGeneration !== generation ||
      lease.controller.signal.aborted ||
      opening.signal.aborted
    ) {
      throw staleChannelGeneration();
    }
  }

  private assertContextBinding(
    target: RemoteTarget,
    lease: BackendLease,
    context: TransportContext,
  ): void {
    if (context.sourceServerId === undefined && context.generation === undefined) return;
    const ingress = lease.activeIngress;
    const issued = ingress && this.ingressLeases.get(ingress);
    if (!ingress || !issued?.binding) throw staleChannelGeneration();
    try {
      if (!lease.sourceServerId) {
        throw new Error("Source Server identity is not authenticated");
      }
      const current = createSourceServerGenerationBinding(
        lease.sourceServerId,
        ingress.generation,
      );
      const expected = createSourceServerGenerationBinding(
        context.sourceServerId ?? lease.sourceServerId,
        context.generation ?? ingress.generation,
      );
      assertSourceServerGeneration(current, expected);
      assertSourceServerGeneration(current, issued.binding);
      if (context.sourceServerId !== undefined) {
        assertSourceServerIdentity(lease.sourceServerId, context.sourceServerId);
      }
    } catch (error) {
      throw new SourceServerTransportOperationError(
        error instanceof Error ? error.message : "Source Server binding is unavailable",
        "remote-connection-canceled",
        false,
      );
    }
    this.assertActiveIngress(target, lease, ingress);
  }

  public bindAuthenticatedSourceServer(
    target: RemoteTarget,
    ingress: SourceServerIngressInfo,
    sourceServerId: string,
  ): SourceServerGenerationBinding {
    const lease = this.backends.get(target);
    if (!lease) throw staleChannelGeneration();
    this.assertActiveIngress(target, lease, ingress);
    const issued = this.ingressLeases.get(ingress);
    if (!issued) throw staleChannelGeneration();
    try {
      const normalized = assertSourceServerIdentity(lease.sourceServerId, sourceServerId);
      lease.sourceServerId = normalized;
      const binding = createSourceServerGenerationBinding(normalized, ingress.generation);
      issued.binding = binding;
      return binding;
    } catch (error) {
      throw new SourceServerTransportOperationError(
        error instanceof Error ? error.message : "Authenticated Source Server identity is invalid",
        "remote-connection-canceled",
        false,
      );
    }
  }

  public createFileTransfer(target: RemoteTarget, ownerSignal: AbortSignal): SourceServerFileTransfer {
    // 附件能力只能借用已握手的这一代；旧闭包不能按同一个 target 重建 backend。
    const lease = this.backends.get(target);
    const ingress = lease?.activeIngress;
    const issued = ingress && this.ingressLeases.get(ingress);
    if (!lease?.acquired || !ingress || !issued?.binding) {
      throw new Error("Source Server file transfer is unavailable");
    }
    this.assertContextBinding(target, lease, issued.binding);
    // 修复原因（2026-12-27）：未认证的 opening 不是文件能力；命令和上传只借原 ingress 的完整信号及在线代。
    const signal = AbortSignal.any([issued.signal, ownerSignal]);
    signal.throwIfAborted();
    const assertCurrent = (operationSignal: AbortSignal) => {
      this.assertActiveIngress(target, lease, ingress);
      operationSignal.throwIfAborted();
    };
    return {
      signal,
      exec: async (command, callerSignal) => {
        const commandSignal = callerSignal ? AbortSignal.any([callerSignal, signal]) : signal;
        assertCurrent(commandSignal);
        const backend = await waitForTransport(lease.ready, commandSignal);
        assertCurrent(commandSignal);
        const stream = await waitForTransport(
          backend.exec(command, commandSignal),
          commandSignal,
          destroyStdioStream,
        );
        try {
          assertCurrent(commandSignal);
          return bindCommandLifetime(stream, commandSignal);
        } catch (error) {
          destroyStdioStream(stream);
          throw error;
        }
      },
      upload: async (localPath, remotePath, options) => {
        const uploadSignal = options?.signal ? AbortSignal.any([options.signal, signal]) : signal;
        assertCurrent(uploadSignal);
        const backend = await waitForTransport(lease.ready, uploadSignal);
        assertCurrent(uploadSignal);
        // 修复原因（2026-12-27）：backend 的最后一次进度可能晚于撤销或请求结算，不能送到复用操作号的新代。
        let settled = false;
        const onProgress = options?.onProgress;
        try {
          await waitForTransport(backend.upload(localPath, remotePath, {
            signal: uploadSignal,
            onProgress: onProgress && ((progress) => {
              if (!settled && !uploadSignal.aborted) {
                try {
                  assertCurrent(uploadSignal);
                  onProgress(progress);
                } catch {
                  // 当前代已失权；调用方会从 upload 的失败结果收口，不能再交付迟到进度。
                }
              }
            }),
          }), uploadSignal);
          assertCurrent(uploadSignal);
        } finally {
          settled = true;
        }
      },
    };
  }

  public async probe(
    target: RemoteTarget,
    context: TransportContext,
    options: SourceServerProbeOptions = {},
  ): Promise<SourceServerProbeResult> {
    throwIfAborted(context.signal);
    const { backend, signal } = await this.getBackend(target, context);
    signal.throwIfAborted();
    try {
      return await waitForTransport(probeSourceServer(backend, { ...context, signal }, options), signal);
    } catch (error) {
      // Bug 原因：catch 对所有失败都套 preflight 阶段兜底，握手超时、握手前断开等未识别的
      // 传输失败被报成“设备环境不满足安装要求”；断线恢复耗尽预算时横幅也沿用该误报。
      // 只有远端环境检查本身失败才是预检失败，传输失败识别不了就归入未知。
      // 修复原因（2026-12-27）：原生取消异常的 code 只读，不能被 Object.assign 改写成无关的 TypeError。
      if (error instanceof DOMException) throw error;
      const failure = normalizeRemoteConnectionError(
        error,
        error instanceof SourceServerProbeEnvironmentError ? "preflight" : undefined,
      );
      throw Object.assign(error instanceof Error ? error : new Error(failure.message), failure);
    }
  }

  public async installOrUpdate(
    target: RemoteTarget,
    release: ServerReleaseAsset,
    context: TransportContext,
    options: SourceServerInstallOrUpdateOptions = {},
  ): Promise<void> {
    let phase = "preflight";
    try {
      await this.installRelease(
        target,
        release,
        {
          ...context,
          onLog: (event) => {
            phase = event.phase;
            context.onLog?.(event);
          },
        },
        options,
      );
    } catch (error) {
      if (error instanceof DOMException) throw error;
      const failure = normalizeRemoteConnectionError(error, phase);
      throw Object.assign(error instanceof Error ? error : new Error(failure.message), failure);
    }
  }

  private async installRelease(
    target: RemoteTarget,
    release: ServerReleaseAsset,
    context: TransportContext,
    options: SourceServerInstallOrUpdateOptions,
  ): Promise<void> {
    throwIfAborted(context.signal);
    const { backend, signal } = await this.getBackend(target, context);
    signal.throwIfAborted();
    // 同进程并行操作不能互删 staging；保留末尾 epoch 供旧目录回收使用。
    const operationId = `${process.pid}-${randomUUID()}-${Date.now()}`;
    const bootstrapRootShell = `${SERVER_ROOT_SHELL}/.bootstrap-${operationId}`;
    const bootstrapDirShell = `${bootstrapRootShell}/extract`;
    const remoteArchive = `~/.zcode/server/.bootstrap-${operationId}/zcode-server.tar.gz`;
    const remoteArchiveShell = `${bootstrapRootShell}/zcode-server.tar.gz`;
    const cleanupCommand = `rm -rf ${bootstrapRootShell}`;
    const cleanupStaleBootstrapRootsCommand =
      "now_ms=$(($(date +%s) * 1000)); " +
      `for candidate in ${SERVER_ROOT_SHELL}/.bootstrap-*; do ` +
      '[ -d "$candidate" ] || continue; ' +
      "name=${candidate##*/}; " +
      "created_ms=${name##*-}; " +
      'case "$created_ms" in ""|*[!0-9]*) continue ;; esac; ' +
      "age_ms=$((now_ms - created_ms)); " +
      `[ "$age_ms" -le ${STALE_BOOTSTRAP_AGE_MS} ] || rm -rf -- "$candidate"; ` +
      "done";
    const prepareBootstrapRoot = async (): Promise<void> => {
      signal.throwIfAborted();
      const result = await runCommand(
        backend,
        signal,
        // Bug 原因：Controller 在 SFTP/upload 中被强制退出时，JS catch 和远端 EXIT trap
        // 都没有机会运行，Server root 会永久积累数十 MiB 的半包。下次安装只回收带合法
        // epoch 后缀且超过 30 分钟的私有 staging；新鲜并发操作和未知目录一律保留。
        `${cleanupStaleBootstrapRootsCommand} && rm -rf ${bootstrapRootShell} && mkdir -p ${bootstrapRootShell}`,
      );
      if (result.exitCode !== 0) {
        throw new Error(result.stderr.trim() || "Source Server bootstrap staging failed");
      }
    };
    // Bug 原因：R3 切换完整 archive 后曾无条件走 Desktop upload，SSH 表单保存的
    // remote-download 变成无效选项。这里只分流 archive 获取位置，后续仍汇合到同一 installer。
    const remoteDownload =
      target.kind === "ssh" &&
      normalizeRemoteAssetInstallMode(target.assetInstallMode) === "remote-download" &&
      // Bug 原因：开发态 resolver 已固定本轮本地 archive；若仍按 Profile 偏好直下，
      // bootstrap 产物会被 CDN 同版本 release 替换。显式本地路径拥有更高的制品来源优先级。
      !release.localArchivePath;
    if (remoteDownload) {
      context.onLog?.({
        phase: "download",
        message: `Downloading Source Server ${release.version} on remote host`,
      });
      const downloadCommand = await waitForTransport(buildSourceServerReleaseDownloadCommand({
        backend,
        release,
        remoteArchive,
        onLog: (message) => { if (!signal.aborted) context.onLog?.({ phase: "download", message }); },
      }), signal);
      await prepareBootstrapRoot();
      const downloadResult = await runCommand(backend, signal, downloadCommand, (line) => {
        if (/^download progress:/iu.test(line.trim()))
          context.onLog?.({ phase: "download", message: line.trim() });
      });
      if (downloadResult.exitCode !== 0) {
        await runCommand(backend, signal, cleanupCommand).catch(() => undefined);
        throw new Error(
          downloadResult.stderr.trim() || "Remote Source Server archive download failed",
        );
      }
    } else {
      if (!release.localArchivePath) {
        throw new Error("Source Server local archive is unavailable for upload");
      }
      // Bug 原因：本地下载上传路径过去不做 tar preflight，会先传完整 archive，
      // 最后才在远端解压阶段失败；且旧提示错误地建议用户切回同样需要 tar 的本地上传。
      context.onLog?.({
        phase: "preflight",
        message: "Checking remote installation prerequisites",
      });
      await waitForTransport(detectRemoteTarTool(backend, {
        log: (message) => context.onLog?.({ phase: "preflight", message: String(message) }),
      }), signal);
      await prepareBootstrapRoot();
      context.onLog?.({
        phase: "upload",
        message: `Uploading Source Server ${release.version}`,
      });
      const uploadStartedAt = Date.now();
      try {
        signal.throwIfAborted();
        await waitForTransport(backend.upload(release.localArchivePath, remoteArchive, {
          signal,
          onProgress: ({ uploadedBytes, totalBytes }) => !signal.aborted &&
            context.onLog?.({
              phase: "upload",
              message: `upload progress: ${(totalBytes > 0 ? (uploadedBytes / totalBytes) * 100 : 0).toFixed(1)}% (${(uploadedBytes / 1048576).toFixed(1)}/${(totalBytes / 1048576).toFixed(1)} MB, ${(uploadedBytes / 1048576 / Math.max(0.001, (Date.now() - uploadStartedAt) / 1000)).toFixed(2)} MB/s)`,
              progress: totalBytes > 0 ? uploadedBytes / totalBytes : 0,
            }),
        }), signal);
      } catch (error) {
        await runCommand(backend, signal, cleanupCommand).catch(() => undefined);
        throw error;
      }
    }
    context.onLog?.({ phase: "extract", message: INSTALL_PROGRESS_MESSAGES.extract });
    const command = [
      "set -eu",
      // Bug 原因：running-task guard 让 update 非零退出后，`&& rm` 永远不会执行，远端
      // archive 与 bootstrap staging 会持续残留。EXIT trap 覆盖成功、guard、解压失败和中断。
      `trap ${quoteShellArg(cleanupCommand)} EXIT`,
      // Bug 原因：安全加固/最小服务器常把 /tmp 设为 noexec 或很小的 tmpfs。过去虽把
      // 解压目录移到 Server root，75MB archive 仍先写 /tmp，容量不足时上传到 90% 才
      // EPIPE。archive 与可执行 bootstrap 必须一起位于同一私有 Server staging root。
      `rm -rf ${bootstrapDirShell}`,
      `mkdir -p ${bootstrapDirShell}`,
      `tar -xzf ${remoteArchiveShell} -C ${bootstrapDirShell} --strip-components=1`,
      // Bug 原因：update 现在会重启完整 daemon；若不把既有 transport 能力边界传给目标
      // bootstrap CLI，WSL/Docker 会在 handoff 时误尝试注册不可用的 systemd user service。
      `${this.kind === "ssh" ? "" : "ZCODE_SERVER_SKIP_SERVICE_REGISTRATION=1 "}${bootstrapDirShell}/bin/zcode update --from-archive ${remoteArchiveShell}${options.force ? " --force" : ""}${options.allowDowngrade ? " --allow-downgrade" : ""} --server-root ${SERVER_ROOT_SHELL} --json --progress --prepare-credentials`,
    ].join(" && ");
    // 上传完成后命令仍需解压、整树校验和 daemon 换代；必须实时消费阶段，不能等退出才显示。
    signal.throwIfAborted();
    const result = await runCommand(backend, signal, command, (line) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return;
      }
      const event = sourceServerInstallProgressSchema.safeParse(value);
      if (event.success) {
        context.onLog?.({
          phase: event.data.phase,
          message: INSTALL_PROGRESS_MESSAGES[event.data.phase],
        });
      }
    });
    signal.throwIfAborted();
    if (result.exitCode !== 0) {
      throw createServerCommandError(result, "Source Server archive installation failed");
    }
    const response = readLastJsonLine(result.stdout);
    if (response.ok === false || response.applied !== true) {
      throw new Error("Source Server archive installation did not apply the release");
    }
    context.onLog?.({
      phase: "install",
      message: `Source Server ${release.version} installed`,
    });
  }

  public async ensureDaemon(
    target: RemoteTarget,
    context: TransportContext,
    options: SourceServerEnsureDaemonOptions = {},
  ): Promise<SourceServerIngressInfo> {
    // daemon 状态、入口凭据和后续 channel 必须属于同一代；读凭据前不能按 target 再建连接。
    const { backend, signal, lease } = await this.getBackend(target, context, "handshake");
    const opening = lease.opening;
    const generation = lease.openingGeneration;
    if (!opening || generation === undefined) throw staleChannelGeneration();
    this.assertCurrentOpening(target, lease, opening, generation, signal);
    let status = options.observedStatus;
    const observedReady =
      status?.state === "ready" && Number.isInteger(status.port) && (status.port as number) > 0;
    if (!observedReady) {
      context.onLog?.({ phase: "daemon", message: "Starting Source Server" });
      const result = await this.execOnBackend(
        backend,
        signal,
        ["serve", "--daemon", "--json", "--prepare-credentials"],
      );
      this.assertCurrentOpening(target, lease, opening, generation, signal);
      status = readServerCommandResult(result, "Source Server daemon failed to start") as
        SourceServerProbeResult["daemonStatus"];
    }
    // Bug 原因：probe 刚确认 ready 后仍重复执行 serve --daemon，会多占一个远端 round-trip，
    // 让冷启动在 10 秒预算边缘失败。ready status 只复用端口；ingress token 仍每次重新读取。
    if (!status) throw new Error("Source Server daemon status is unavailable");
    const port = status.port;
    if (!Number.isInteger(port) || (port as number) <= 0) {
      throw new Error("Source Server daemon did not report a valid ingress port");
    }
    // Bug 原因：复用 probe 已确认就绪的 daemon 时也按 serviceRegistered 打印
    // “started in detached fallback mode”，日志读起来像每次连接都另起了一个实例。
    // 启动方式只在本次实际执行 serve --daemon 时报告。
    if (observedReady) {
      context.onLog?.({ phase: "daemon", message: "Reusing running Source Server" });
    } else if (status.serviceRegistered === false) {
      // Bug 原因：systemd 装载失败后 CLI 改用 fallback，原因只在本次输出的 serviceFallbackReason 里；
      // 不写进连接日志，用户和排障都看不出这次为什么没有用 OS 用户服务。脱敏由连接日志统一处理。
      const fallbackReason =
        typeof status.serviceFallbackReason === "string" ? status.serviceFallbackReason.trim() : "";
      context.onLog?.({
        phase: "daemon",
        message: `Source Server started in detached fallback mode for this remote environment${fallbackReason ? ` (${fallbackReason})` : ""}`,
      });
    } else if (status.serviceRegistered === true) {
      context.onLog?.({
        phase: "daemon",
        message: "Source Server registered with the remote OS user service manager",
      });
    }
    this.assertCurrentOpening(target, lease, opening, generation, signal);
    const ingressToken = (
      await waitForTransport(backend.readFile(`${SERVER_ROOT_READ_PATH}/run/ingress-token`), signal)
    ).trim();
    this.assertCurrentOpening(target, lease, opening, generation, signal);
    if (!ingressToken) throw new Error("Source Server ingress token is missing");
    const ingress: SourceServerIngressInfo = {
      port: port as number,
      ingressToken,
      generation,
      ...(observedReady ? { reusedProbeStatus: true } : {}),
    };
    this.assertCurrentOpening(target, lease, opening, generation, signal);
    lease.activeIngress = ingress;
    this.ingressLeases.set(ingress, { lease, signal });
    return Object.freeze(ingress);
  }

  public async openChannel(
    target: RemoteTarget,
    ingress: SourceServerIngressInfo,
    context: TransportContext,
  ): Promise<Duplex> {
    throwIfAborted(context.signal);
    const issued = this.ingressLeases.get(ingress);
    if (!issued || this.backends.get(target) !== issued.lease) {
      throw staleChannelGeneration();
    }
    this.assertActiveIngress(target, issued.lease, ingress);
    this.assertContextBinding(target, issued.lease, context);
    const lifetime = issued.lease.controller.signal;
    const signal = context.signal ? AbortSignal.any([context.signal, issued.signal]) : issued.signal;
    signal.throwIfAborted();
    const backend = await waitForTransport(issued.lease.ready, signal);
    this.assertActiveIngress(target, issued.lease, ingress);
    this.assertContextBinding(target, issued.lease, context);
    const open = async (): Promise<Duplex> => {
      this.assertActiveIngress(target, issued.lease, ingress);
      signal.throwIfAborted();
      const direct = backend as DirectChannelBackend;
      if (this.kind === "ssh" && direct.openDirectTcpChannel) {
        try {
          return await direct.openDirectTcpChannel(ingress.port, signal);
        } catch (error) {
          // 只有仍在线的 SSH 拒绝了转发才可走代理；取消或失联不能再发一条远端命令。
          signal.throwIfAborted();
          context.onLog?.({
            phase: "channel",
            message: `SSH direct-tcpip unavailable; using proxy-stdio (${error instanceof Error ? error.message : String(error)})`,
          });
        }
      }
      signal.throwIfAborted();
      const stream = await backend.exec(
        `${SERVER_BIN_SHELL} server proxy-stdio --server-root ${SERVER_ROOT_SHELL}`,
        signal,
      );
      if (signal.aborted) {
        destroyStdioStream(stream);
        signal.throwIfAborted();
      }
      return duplexFromStdio(stream);
    };
    // 交接前操作取消负责回收迟到的流；交接后只跟随物理代际，不把正常 HTTP close 当作掉线。
    const release = (stream: Duplex) => {
      if (stream.destroyed) return;
      try {
        stream.destroy();
      } catch {
        console.warn("[source-server] Failed to release transport channel");
      }
    };
    const channel = await waitForTransport(open(), signal, release);
    const close = () => release(channel);
    try {
      // 修复原因（2026-12-27）：开流完成到交付之间仍可换代；复核失败时流尚未移交，必须由本次打开者回收。
      this.assertActiveIngress(target, issued.lease, ingress);
      this.assertContextBinding(target, issued.lease, context);
      signal.throwIfAborted();
      if (channel.destroyed || channel.readableEnded || channel.writableEnded) {
        throw new Error("Source Server channel closed before attachment");
      }
      lifetime.addEventListener("abort", close, { once: true });
      if (lifetime.aborted) throw abortTransportError(lifetime);
      channel.once("close", () => lifetime.removeEventListener("abort", close));
      return channel;
    } catch (error) {
      lifetime.removeEventListener("abort", close);
      close();
      throw error;
    }
  }

  public async exec(
    target: RemoteTarget,
    argv: string[],
    context: TransportContext,
  ): Promise<RemoteExecResult> {
    throwIfAborted(context.signal);
    const { backend, signal, lease } = await this.getBackend(target, context);
    this.assertContextBinding(target, lease, context);
    const boundSignal = context.generation !== undefined && lease.opening
      ? AbortSignal.any([signal, lease.opening.signal])
      : signal;
    return this.execOnBackend(backend, boundSignal, argv);
  }

  private execOnBackend(backend: IRemoteBackend, signal: AbortSignal, argv: string[]) {
    const hasServerRoot = argv.includes("--server-root");
    // `restart` 会在远端重新执行 serve --daemon，必须与它一样保持 detached fallback（R2 §8.1）。
    const startsDaemon =
      (argv[0] === "serve" && argv.includes("--daemon")) || argv[0] === "restart";
    const daemonEnvironment =
      this.kind !== "ssh" && startsDaemon ? "ZCODE_SERVER_SKIP_SERVICE_REGISTRATION=1 " : "";
    const command = [
      // Bug 原因：WSL/Docker 没有稳定的用户级服务管理器；若沿用 SSH 命令会尝试
      // 注册 systemd user service 并在常见环境中失败。两者必须显式进入 detached fallback。
      `${daemonEnvironment}${SERVER_BIN_SHELL}`,
      ...argv.map(quoteShellArg),
      ...(hasServerRoot ? [] : ["--server-root", SERVER_ROOT_SHELL]),
    ].join(" ");
    return runCommand(backend, signal, command);
  }

  public dispose(): void {
    this.disposed = true;
    for (const [target, lease] of this.backends) this.retire(target, lease);
  }

  public cancel(target: RemoteTarget): void {
    const lease = this.backends.get(target);
    if (lease) this.retire(target, lease);
  }

  private retire(target: RemoteTarget, lease: BackendLease, reason?: Error): void {
    // 先摘 owner 再触发 abort/dispose；旧 SSH close 或创建失败迟到时，不能拆掉后继。
    if (this.backends.get(target) !== lease) return;
    this.backends.delete(target);
    const cancellation = reason ?? staleChannelGeneration();
    const opening = lease.opening;
    lease.activeIngress = undefined;
    lease.opening = undefined;
    lease.openingGeneration = undefined;
    lease.sourceServerId = undefined;
    opening?.abort(cancellation);
    lease.controller.abort(cancellation);
    try {
      lease.disconnect?.dispose();
    } catch {
      console.warn("[source-server] Failed to detach transport listener");
    }
    // 回收归 lease 而非每个 waiter；即使 backend 在取消后才创建，也只释放一次。
    void lease.ready.then((backend) => {
      if (backend.disposeAndWait) return backend.disposeAndWait();
      backend.dispose();
    }, () => {}).catch(() => {
      console.warn("[source-server] Failed to dispose transport backend");
    });
  }

  private async getBackend(
    target: RemoteTarget,
    context: TransportContext,
    purpose: "command" | "handshake" = "command",
  ) {
    throwIfAborted(context.signal);
    if (this.disposed || target.kind !== this.kind) {
      throw new Error(`Transport ${this.kind} cannot handle target ${target.kind}`);
    }
    let lease = this.backends.get(target);
    if (!lease) {
      const controller = new AbortController();
      const created: BackendLease = {
        // 先登记 lease，再启动 backend；同步重入也只能加入本次创建。
        ready: Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return this.createBackend(target);
        }),
        controller,
        nextGeneration: 0,
        waiters: 0,
        acquired: false,
      };
      this.backends.set(target, created);
      void created.ready.then((backend) => {
        if (this.backends.get(target) !== created) return;
        // 失联可能先于 channel close，甚至在订阅时同步回放。
        const subscription = backend.onDidDisconnect?.((event) =>
          this.retire(target, created, event.error),
        );
        if (this.backends.get(target) === created) created.disconnect = subscription;
        else subscription?.dispose();
      }, () => {
        this.retire(target, created);
      }).catch(() => this.retire(target, created));
      lease = created;
    }
    let signal = context.signal
      ? AbortSignal.any([context.signal, lease.controller.signal])
      : lease.controller.signal;
    if (purpose === "handshake") {
      // 修复原因（2026-12-27）：WS 换代可复用同一 backend。首次 await 前同步撤销旧开流，
      // 否则旧凭据或转发可在等待 lease 时抢先交付。已移交的 WS 仍只跟随物理 owner。
      const previous = lease.opening;
      const opening = new AbortController();
      const generation = lease.nextGeneration + 1;
      lease.nextGeneration = generation;
      lease.opening = opening;
      lease.openingGeneration = generation;
      lease.activeIngress = undefined;
      signal = AbortSignal.any([signal, opening.signal]);
      // 修复原因（2026-12-27）：abort 可同步触发又一次重连，先登记本代，回调返回后不得覆盖更晚的 opening。
      previous?.abort(staleChannelGeneration());
    }
    lease.waiters++;
    try {
      const backend = await waitForTransport(lease.ready, signal);
      signal.throwIfAborted();
      lease.acquired = true;
      return { backend, signal, lease };
    } finally {
      // 单个调用取消不能撤掉别人的 transport；只有无人接管的创建才需要主动回收。
      if (--lease.waiters === 0 && !lease.acquired) this.retire(target, lease);
    }
  }
}

export function createSourceServerTransportAdapter(
  kind: "ssh" | "wsl" | "docker",
  options: CreateSourceServerTransportAdapterOptions = {},
): SourceServerTransportAdapter {
  return new BackendSourceServerTransportAdapter(
    kind,
    options.createBackend ?? createRemoteBackend,
  );
}
