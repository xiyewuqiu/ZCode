import { hostname } from "node:os";
import {
  createLegacyServerCredentialCipher,
  resolveServerCredentialFile,
  ZCODE_CREDENTIALS_FILE_ENV,
} from "@zcode/shared/credential-security";
import {
  createServerHostServices,
  disposeServiceResourcesAndWait,
  materializeZCodeBuiltinProviderConfig,
  probeAgentHostIdle,
  getAppConfigDir,
  getCredentialsFilePath,
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  createTopicResourcePeers,
} from "@zcode/services/node";
import { CoreUpdateGate } from "./updateIdle.js";
import { IZCodeAgentService } from "@zcode/services";
import { ZCODE_APP_VERSION_ENV, ZCODE_VERSION, type SourceServerRunningTask } from "@zcode/shared";
import { createCoreHttpServer } from "./http.js";
import { createIngressToken } from "./ingressToken.js";
import { resolveCoreServerId } from "./serverIdentity.js";
import { createTaskActivityTracker } from "./taskActivityTracker.js";
import {
  SERVER_CREDENTIAL_FORMAT,
  SERVER_CREDENTIAL_FORMAT_ENV,
} from "../contracts.js";
import { resolveServerLayout } from "../runtime/paths.js";
import { bindSupervisor, log, reportIpcError, send, sendReady, startHeartbeat } from "./core/index.js";

declare const __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__: string | undefined;

// 进程只承载一个 Core。先合并启动再创建 relay、活动上报器和 HTTP 入口，否则重复装配
// 即使命中同一 Source，也会带上不同的回调绑定和不同的 ingress token。
let instance: { key: string; ready: Promise<void>; closing: boolean } | undefined;

export function runServerCore(generation: number): Promise<void> {
  const key = JSON.stringify([generation, process.env.ZCODE_SERVER_ROOT, process.env.ZCODE_DATA_BASE_DIR]);
  if (instance) {
    if (instance.closing) return Promise.reject(new Error("fault.host.draining"));
    if (instance.key !== key) return Promise.reject(new Error("Conflicting Source Server Core identity"));
    return instance.ready;
  }
  const current = { key, closing: false, ready: Promise.resolve() };
  instance = current;
  current.ready = startCore(generation, () => { current.closing = true; }).catch((error) => {
    if (instance === current) instance = undefined;
    throw error;
  });
  return current.ready;
}

async function startCore(generation: number, markClosing: () => void): Promise<void> {
  // Bug 原因：Agent 的模型请求头从 ZCODE_APP_VERSION 读 App 版本，缺失时回退到 CLI 包版本
  // （0.17.0）。本地由 Desktop main 注入；远端 Core 由 SSH/WSL/Docker exec → Supervisor fork 拉起，
  // 整条链都没有这个 env，远端请求于是报 0.17.0（按客户端版本拦截的网关会拒绝）。升级时旧 Supervisor
  // 会拉起新 release 的 Core，所以只能由 Core 用自身编译期版本写入，Agent spawn 时继承。
  process.env[ZCODE_APP_VERSION_ENV] = ZCODE_VERSION;
  // 启动期已有 IPC：异步装配完成后才订阅会漏掉 stop，甚至在父进程消失后开放业务入口。
  let stopReason: string | undefined;
  let idleRequestId: string | undefined;
  let updateGate: CoreUpdateGate | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  const requestShutdown = (reason: string, requestId?: string): void => {
    if (stopReason) return;
    markClosing();
    stopReason = reason;
    idleRequestId = requestId;
    // ready 的 send 回调尚未回来时 shutdown 还没有装好，但 HTTP 已在监听。
    // 同步封住两条 WS 与服务准入，实际排空仍由下面唯一的 cleanup 等待。
    updateGate?.beginClosing();
    void host?.services.beginClosing();
    if (shutdown) void shutdown();
  };
  const unbind = bindSupervisor(generation, {
    isStopping: () => !!stopReason,
    getUpdateGate: () => updateGate,
    requestShutdown,
  });
  if (!process.connected) process.exit(0);

  let host: Awaited<ReturnType<typeof createServerHostServices>> | undefined;
  let http: Awaited<ReturnType<typeof createCoreHttpServer>> | undefined;
  let tracker: ReturnType<typeof createTaskActivityTracker> | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let onWorktreeActivity: () => void = () => {};
  const cleanup = async (): Promise<void> => {
    markClosing();
    updateGate?.beginClosing();
    host?.services.beginClosing();
    clearInterval(heartbeat);
    onWorktreeActivity = () => {};
    // 连接注销仍使用 Agent，必须先封写并排空连接；任何一步失败也不能跳过后续回收。
    const errors: unknown[] = [];
    for (const release of [
      () => tracker?.dispose(),
      () => http?.close(),
      () => host && disposeServiceResourcesAndWait(host.services),
    ]) {
      try { await release(); } catch (error) { errors.push(error); }
    }
    unbind();
    if (errors.length) throw new AggregateError(errors, "Source Server Core cleanup failed");
  };
  try {
    await initialize();
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      // 修复原因（2026-12-27）：启动失败后的清理没有 traceId，首参传文案会生成伪 trace。
      log.error(undefined, "Core cleanup after startup failure failed", cleanupError);
    }
    throw error;
  }

  shutdown = async () => {
    try {
      await cleanup();
    } catch (error) {
      // 修复原因（2026-12-27）：Core 关停不关联请求，首参显式留空以免将错误文案当作 traceId。
      log.error(undefined, "Core shutdown failed", error);
      await send({ type: "fatal", message: "Source Server Core cleanup failed" }).catch(reportIpcError);
      process.exit(1);
    }
    await send({ type: "shutdown-ack", ...(idleRequestId ? { generation, requestId: idleRequestId } : {}) }).catch(reportIpcError);
    await send({ type: "exit", reason: stopReason }).catch(reportIpcError);
    process.exit(0);
  };
  if (stopReason) await shutdown();

  async function initialize(): Promise<void> {
    const layout = resolveServerLayout(process.env.ZCODE_SERVER_ROOT?.trim());
    // Bug 原因（ZCT-2120452663971209216）：共享库被同机 Desktop 固定为系统库后，Core 读不到其密钥。
    // 准备命令此时已创建 Server 自有库；Core 只读该事实，并在任何凭据读写方创建前写入或清除
    // 进程环境，Core 内的凭据服务、兼容 cipher 和拉起的 Agent 由此指向同一文件。
    const credentialsFile = await resolveServerCredentialFile({
      sharedFilePath: layout.sharedCredentialsFile,
      serverFilePath: layout.serverCredentialsFile,
    });
    if (credentialsFile === layout.serverCredentialsFile) {
      process.env[ZCODE_CREDENTIALS_FILE_ENV] = credentialsFile;
    } else {
      delete process.env[ZCODE_CREDENTIALS_FILE_ENV];
    }
    const topicResourcePeers = createTopicResourcePeers();
    const explicitZCodeBuiltinProviderConfigFilePath =
      process.env[ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
    // Built-in Config 物化到所属 Environment 配置根（~/.zcode/v2）而不是 release 自带的 runtime 目录：
    // release 目录是不可变的，同一 releaseId 重装时 assertExistingReleaseMatches 会重算整棵树的
    // 内容哈希，多出的物化文件会让校验失败。
    const zcodeBuiltinProviderConfigFilePath = explicitZCodeBuiltinProviderConfigFilePath
      ? explicitZCodeBuiltinProviderConfigFilePath
      : typeof __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__ === "string"
        ? await materializeZCodeBuiltinProviderConfig({
            environmentConfigRoot: getAppConfigDir(),
            content: __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__,
          })
        : undefined;
    if (!zcodeBuiltinProviderConfigFilePath) {
      throw new Error(
        `当前构建未嵌入 ZCode Built-in Provider Config，且未设置 ${ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV}`,
      );
    }
    const sourceServerId = (await resolveCoreServerId()) ?? hostname() ?? "zcode-server";
    // 旧 Supervisor 会自行回滚，候选 Core 在 owner 换代前必须保持旧格式可读。
    const legacyUpdateOwner =
      process.env[SERVER_CREDENTIAL_FORMAT_ENV] !== String(SERVER_CREDENTIAL_FORMAT);
    const credentialCipherProvider = legacyUpdateOwner
      ? await createLegacyServerCredentialCipher({ filePath: getCredentialsFilePath() })
      : undefined;
    // 正在进行的受管 worktree 操作会被 Core 停止中断（docs/git/worktree.md §6.4）：与运行中的会话列在
    // 同一份清单里，远端更新、停止与重启前的确认因此会提示。服务先于 tracker 创建，回调晚绑定。
    let worktreeActivities: readonly SourceServerRunningTask[] = [];
    if (stopReason) return;
    host = await createServerHostServices({
      sourceServerId,
      zcodeBuiltinProviderConfigFilePath,
      providerProvisioningTargetEnabled: true,
      credentialCipherProvider,
      topicResourceRelayChannel: (request) => topicResourcePeers.getChannel(request),
      worktreeActivityReporter: {
        onDidChangeWorktreeActivities: (activities) => {
          worktreeActivities = activities.map(({ kind, path }) => ({ kind, path }));
          onWorktreeActivity();
        },
      },
    });
    if (stopReason) return;
    const { services, workspaceIdentityMapper } = host;
    const agent = services.get(IZCodeAgentService);
    const activity = createTaskActivityTracker(agent);
    tracker = activity;
    // 计数与清单同源。初始状态同样主动上报，不能等首个心跳才知道有 worktree 活动。
    const readRunningTasks = () => [...activity.readRunningTasks(), ...worktreeActivities];
    const gate = new CoreUpdateGate(
      () => probeAgentHostIdle(agent),
      () => !!stopReason || !process.connected || readRunningTasks().length !== 0,
      // 集合只在 open 且没有在途调用时给出版本；与 Agent 内部探测使用同一个 owner。
      () => services.idleRevision,
    );
    const ingressToken = await createIngressToken(layout);
    if (stopReason) return;
    http = await createCoreHttpServer(services, {
      serverId: sourceServerId,
      ingressToken,
      workspaceIdentityMapper,
      topicResourcePeers,
      updateGate: gate,
    });
    if (stopReason) return;
    updateGate = gate;
    const publishActivity = () => {
      if (stopReason) return;
      gate.activityChanged();
      const runningTasks = readRunningTasks();
      void send({ type: "task-activity", runningTasks, runningTaskCount: runningTasks.length }).catch(reportIpcError);
    };
    onWorktreeActivity = publishActivity;
    activity.onDidChangeRunningTaskCount(publishActivity);
    publishActivity();
    await sendReady(generation, http);
    if (stopReason) return;
    heartbeat = startHeartbeat(readRunningTasks);
  }
}
