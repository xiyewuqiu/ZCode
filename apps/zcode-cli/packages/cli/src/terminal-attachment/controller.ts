import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
  EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_POLL_INTERVAL_MS,
  parseRemoteWorkspaceIdentity,
  type ExternalApiEvent,
  type ExternalApiSessionsReadResult,
  type ExternalApiWorkspaceTarget,
} from "@zcode/shared";
import type { GlobalOptions, RunContext } from "@zcode/shared-types";
import type { TuiOptions, TuiSubmitPromptResult } from "@zcode/tui";
import type { ParsedGlobalArgs } from "../arguments.js";
import type { RunDependencies } from "../cli-types.js";
import type { TerminalServiceEnvironment } from "../env.js";
import { parseSlashCommand } from "../command-center.js";
import { resolveCliCwd } from "../cwd.js";
import { registerCliShutdownHandlers } from "../shutdown.js";
import { loadTuiRuntime } from "../tui-runtime-loader.js";
import {
  connectTerminal, ServiceFailure, terminalError, unknownOutcome,
  type TerminalClient, type TerminalEventCursor,
} from "./client.js";

interface AttachmentInvocation {
  ctx: RunContext;
  parsed: ParsedGlobalArgs;
  service: TerminalServiceEnvironment;
  deps: Pick<RunDependencies, "cwd" | "shutdownProcess" | "exitProcess" | "terminalFetch" | "runTui">;
  options: GlobalOptions;
  toolDisallowlist?: readonly string[];
  version: string;
}

const SUPPORTED_OPTIONS = new Set([
  "service", "list-sessions", "read-only", "workspace-identity", "remote-session-id", "resume", "continue",
  "cwd", "prompt", "json", "output-format", "locale", "no-color", "verbose",
]);
const HISTORY_ROWS = 200;
const MAX_ROW_CHARS = 16_384;
const MAX_SESSION_ID = 256;
const POLL_MS = EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_POLL_INTERVAL_MS;

type SessionRows = NonNullable<TuiSubmitPromptResult["restoredMessages"]>;
type Observation = TerminalEventCursor & {
  snapshot: ExternalApiSessionsReadResult;
  rows: SessionRows;
};

function sessionKey(id: string): string {
  // 会话号是挂接和后续写入的目标，不是普通文本；先 trim 会把错误参数改投给另一会话。
  if (!id || id.length > MAX_SESSION_ID || /[\s\p{Cc}]/u.test(id) || stripVTControlCharacters(id) !== id) {
    throw new ServiceFailure("Invalid service session ID.");
  }
  return id;
}

function resolveTarget({ deps, parsed: { values } }: AttachmentInvocation): ExternalApiWorkspaceTarget {
  const rawIdentity = values["workspace-identity"];
  // 修复原因（2026-12-27）：workspace identity 是路由原值，trim 会把错误参数改投到另一个授权目标。
  if (rawIdentity !== undefined && (!rawIdentity || rawIdentity.trim() !== rawIdentity)) {
    throw new ServiceFailure("--workspace-identity must not have leading or trailing whitespace.");
  }
  const identity = rawIdentity;
  const remoteSessionId = values["remote-session-id"];
  if (rawIdentity !== undefined || remoteSessionId !== undefined) {
    const remote = identity && parseRemoteWorkspaceIdentity(identity);
    if (!remote || !remoteSessionId || /[\s\p{Cc}]/u.test(remoteSessionId)) {
      throw new ServiceFailure("A remote attachment requires both --workspace-identity and --remote-session-id.");
    }
    // 实际 worktree 可以不同于 identity 中的项目路径；不要用本机 stat/resolve 解析远端目录。
    const workspacePath = values.cwd ?? remote.workspacePath;
    if (!posix.isAbsolute(workspacePath) || workspacePath.trim() !== workspacePath) {
      throw new ServiceFailure("--cwd must be an absolute remote workspace path.");
    }
    return { workspacePath, workspaceIdentity: identity, remoteSessionId };
  }
  try {
    return { workspacePath: resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd }) };
  } catch (error) {
    throw new ServiceFailure("Invalid local service workspace; check --cwd.", { cause: error });
  }
}

function route(input: AttachmentInvocation) {
  const { values, positionals } = input.parsed;
  const attach = positionals[0] === "attach";
  if (attach && (positionals.length !== 2 || values.resume !== undefined || values.continue)) {
    throw new ServiceFailure("Use zcode attach <sessionId> without --resume or --continue.");
  }
  if (!attach && positionals.length && (positionals[0] !== "tui" || positionals.length !== 1)) {
    throw new ServiceFailure("Service attachment requires tui, attach <sessionId>, or --prompt.");
  }
  // 允许列表避免将本地 yolo / 工具策略悄悄带入已有会话，或丢弃用户明确指定的限制。
  const unsupported = Object.keys(values).find((key) => !SUPPORTED_OPTIONS.has(key));
  if (unsupported || input.toolDisallowlist || values["output-format"] === "stream-json") {
    const flag = unsupported ?? (input.toolDisallowlist ? "disallowed-tools" : "output-format");
    throw new ServiceFailure(`Unsupported service option: --${flag}.`);
  }
  const id = attach ? sessionKey(positionals[1]) : values.resume && sessionKey(values.resume);
  const listOnly = values["list-sessions"] === true;
  const readOnly = listOnly || values["read-only"] === true;
  if (readOnly && (values.prompt !== undefined || (!listOnly && !id && !values.continue))) {
    throw new ServiceFailure("--read-only requires an existing session and cannot submit a prompt.");
  }
  if (values.prompt !== undefined && (!values.prompt.trim() || values.prompt.trimStart().startsWith("/"))) {
    throw new ServiceFailure("Service --prompt expects non-empty text. Session commands such as /fork are not supported.");
  }
  // 首次握手与手动重连共享这次解析结果，由 connectTerminal 在发请求前统一校验并复制。
  const workspace = resolveTarget(input);
  return { id, listOnly, readOnly, workspace, prompt: values.prompt, latest: values.continue === true };
}

/** 只投影已提交的用户问答，不回放 tool 原始负载、模型私有输入或流式草稿。 */
function projectEvent(event: ExternalApiEvent): SessionRows[number] | undefined {
  const payload = event.payload;
  if (!payload || typeof payload !== "object") return;
  const content = (text: string) => stripVTControlCharacters(text.slice(0, MAX_ROW_CHARS)) +
    (text.length > MAX_ROW_CHARS ? "…" : "");
  if (event.type === "turn.started" && "input" in payload && typeof payload.input === "string") {
    if ("inputVisibility" in payload && payload.inputVisibility !== "user-visible") return;
    // 旧日志的后台通知可能没有 visibility，不能把合成提示词展示成用户发出的消息。
    if ("inputSource" in payload && !("inputVisibility" in payload)) return;
    const input = "epilogueStart" in payload && typeof payload.epilogueStart === "number"
      ? payload.input.slice(0, Math.max(0, payload.epilogueStart)) : payload.input;
    if (input.trim()) return { id: event.eventId, role: "user", content: content(input) };
  }
  if (event.type === "turn.failed") return { id: event.eventId, role: "system", content: "Turn failed." };
  if (event.type !== "turn.completed") return;
  if ("resultType" in payload && payload.resultType !== "success") {
    return { id: event.eventId, role: "system", content: payload.resultType === "cancelled" ? "Turn cancelled." : "Turn failed." };
  }
  if ("response" in payload && typeof payload.response === "string" && payload.response.trim()) {
    return { id: event.eventId, role: "agent", content: content(payload.response) };
  }
}

function serviceMode(value?: string): TuiOptions["initialMode"] {
  switch (value) {
    case "build": case "edit": case "plan": case "guarded": case "yolo": case "auto": return value;
    default: return "auto";
  }
}

async function advance(client: TerminalClient, view: Observation, abort: AbortSignal) {
  // 旧的位置参数会丢失恢复代际和水位。首屏与追读必须把同一绑定的完整游标交给客户端校验。
  const page = await client.events(view, abort);
  abort.throwIfAborted();
  for (const event of page.events) {
    const row = projectEvent(event);
    if (row) view.rows.push(row);
    view.recent.set(event.seq, event.eventId);
    if (view.recent.size > HISTORY_ROWS) view.recent.delete(view.recent.keys().next().value!);
    view.afterSeq = event.seq;
  }
  if (view.rows.length > HISTORY_ROWS) view.rows.splice(0, view.rows.length - HISTORY_ROWS);
  return page.full && page.events.length > 0;
}

async function latestSession(client: TerminalClient, signal: AbortSignal) {
  const latest = (await client.list(signal))[0];
  if (!latest) throw new ServiceFailure("No resumable service session found.");
  return latest.sessionId;
}

async function loadObservation(client: TerminalClient, sessionId: string, signal: AbortSignal, requireEpoch = false) {
  const snapshot = await client.read(sessionId, signal, true);
  if (requireEpoch && !snapshot.eventEpoch) throw new ServiceFailure("Service no longer provides an event epoch.");
  // 快照不含转录，首屏必须补齐近期水位。新握手绝不继承旧观察者的 seq、已读行或去重表。
  const watermark = snapshot.eventSeq ?? 0;
  const view: Observation = {
    sessionId, snapshot, eventEpoch: snapshot.eventEpoch, watermark,
    afterSeq: Math.max(0, watermark - HISTORY_ROWS), recent: new Map(), rows: [],
  };
  do {
    await advance(client, view, signal);
  } while (view.afterSeq < view.watermark);
  signal.throwIfAborted();
  return view;
}

async function createObserver(
  initialClient: TerminalClient, id: string | undefined, lifetime: AbortSignal,
  reopen: (readOnly: boolean, signal: AbortSignal) => Promise<TerminalClient>,
) {
  let client = initialClient;
  let current: Observation | undefined;
  let watch: AbortController | undefined;
  let listener: ((result: TuiSubmitPromptResult) => void) | undefined;
  let submitting = false;
  let binding = false;
  let admission: string | undefined;

  // 退出撤销的是本终端的引用和在途观察，不调用 stop，也不能把 HTTP 请求取消当作服务端已释放写权。
  lifetime.addEventListener("abort", () => {
    listener = undefined;
    current = undefined;
    watch?.abort();
    watch = undefined;
  }, { once: true });

  function render(): TuiSubmitPromptResult {
    const snapshot = current?.snapshot;
    const projection = snapshot?.projection;
    const target = current?.sessionId ?? (client.canCreate ? "new session" : "select a session");
    const readOnly = client.isReadOnly(snapshot?.session) || (!current && !client.canCreate);
    const status = ["Service", target, readOnly ? "read-only" : "text input",
      projection?.status, current && !client.canResume ? "resume unavailable; existing projection only" : undefined,
      admission, client.failure()];
    if (projection?.pendingApprovals.length) {
      status.push(`${projection.pendingApprovals.length} pending approval(s); respond on the authorized client`);
    }
    return {
      sessionId: current?.sessionId, response: "", mode: serviceMode(projection?.mode),
      ...(projection ? { projection: { contextUsed: projection.contextUsed, contextWindow: projection.contextWindow } } : {}),
      restoredMessages: [...(current?.rows ?? []), {
        role: "system", content: stripVTControlCharacters(status.filter(Boolean).join(" · ")),
      }],
    };
  }

  function observe() {
    watch?.abort();
    const view = current;
    const publish = listener;
    if (binding || !view || !publish || lifetime.aborted || client.failure()) return;
    const owner = new AbortController();
    watch = owner;
    const signal = AbortSignal.any([owner.signal, lifetime]);
    // 一个观察代次至多一页在途。短页才等待下一次查询；卸载/切换先撤权，再取消 IO。
    async function follow(bound: Observation, notify: (result: TuiSubmitPromptResult) => void) {
      try {
        while (!signal.aborted) {
          const before = bound.afterSeq;
          const previous = bound.snapshot.projection;
          const more = await advance(client, bound, signal);
          const next = await client.read(bound.sessionId, signal);
          if (signal.aborted || current !== bound) return;
          const kindChanged = bound.snapshot.session.sessionKind !== next.session.sessionKind;
          if (kindChanged && client.isReadOnly(bound.snapshot.session) && !client.isReadOnly(next.session)) {
            throw new ServiceFailure("Session access changed; attach again before sending.");
          }
          // sessions/read 只刷新投影，不带 eventEpoch，不能覆盖首次恢复的游标。
          bound.snapshot = next;
          if (kindChanged || before !== bound.afterSeq || previous.status !== next.projection.status ||
              previous.mode !== next.projection.mode || previous.turnCount !== next.projection.turnCount ||
              previous.contextUsed !== next.projection.contextUsed || previous.contextWindow !== next.projection.contextWindow ||
              previous.pendingApprovals.length !== next.projection.pendingApprovals.length) notify(render());
          if (!more) await delay(POLL_MS, undefined, { signal });
        }
      } catch (error) {
        if (signal.aborted || current !== bound) return;
        client.seal(error);
        notify(render());
      }
    }
    void follow(view, publish);
  }

  async function bind(target: string | undefined, abort: AbortSignal) {
    binding = true;
    watch?.abort();
    const signal = AbortSignal.any([lifetime, abort]);
    try {
      const sessionId = target ?? await latestSession(client, signal);
      const view = await loadObservation(client, sessionId, signal);
      signal.throwIfAborted();
      current = view;
      admission = undefined;
    } catch (error) {
      // 修复原因（2026-12-27）：切换失败会封住旧连接，但原会话投影仍是真实的；显式 /reconnect
      // 必须能用新握手恢复这条原线路，不能把一次失败切换变成只能重启 CLI 的死状态。
      throw client.seal(error);
    } finally {
      binding = false;
      observe();
    }
  }

  async function reconnect(abort: AbortSignal) {
    const previous = current;
    if (!previous || !client.failure() || client.pending()) {
      throw new ServiceFailure("/reconnect requires a disconnected, previously bound session. Otherwise attach again.");
    }
    binding = true;
    watch?.abort();
    const signal = AbortSignal.any([lifetime, abort]);
    const policy = client.reconnectPolicy(previous.snapshot.session);
    let candidate: TerminalClient | undefined;
    try {
      candidate = await reopen(policy.readOnly, signal);
      if (candidate.connectionId === client.connectionId || (client.canResume && !candidate.canResume)) {
        throw new ServiceFailure("Reconnect requires a new connection with the original resume capability.");
      }
      // 只在新绑定和补页完整成功后交接。失败保留旧的封写视图，不能复用 /continue 或首输入。
      const view = await loadObservation(candidate, previous.sessionId, signal, !!previous.eventEpoch);
      signal.throwIfAborted();
      client.close();
      client = candidate;
      current = view;
      if (policy.unconfirmedCommand) admission = unknownOutcome(policy.unconfirmedCommand);
    } finally {
      if (candidate !== client) candidate?.close();
      binding = false;
      observe();
    }
  }

  async function picker(signal: AbortSignal): Promise<TuiSubmitPromptResult> {
    const sessions = await client.list(signal);
    return { ...render(), selection: {
      title: "Service sessions", prompt: "Choose a service session", emptyMessage: "No service sessions.",
      placement: "composer", filterable: true,
      items: sessions.map((session) => ({
        id: session.sessionId, primary: stripVTControlCharacters(session.title) || session.sessionId,
        secondary: session.sessionId, command: `/resume ${sessionKey(session.sessionId)}`,
      })),
    } };
  }

  if (id) await bind(id, lifetime);
  // 只读授权或缺 sessions.write 时仍可通过现有会话发现入口挂接，不能改走本地初始化。
  const initialResult = !id && !client.canCreate ? await picker(lifetime) : render();
  const subscribeAttachment: NonNullable<TuiOptions["subscribeAttachment"]> = (publish) => {
    if (lifetime.aborted) return () => {};
    // 同一发布函数可能重新挂载；旧清理函数不能撤销新订阅。切换会话仅替换轮询，不更换订阅。
    const subscription = (snapshot: TuiSubmitPromptResult) => publish(snapshot);
    listener = subscription;
    observe();
    return () => {
      if (listener !== subscription) return;
      listener = undefined;
      watch?.abort();
    };
  };

  const submitPrompt: TuiOptions["submitPrompt"] = async (input, { abortSignal }) => {
    if (lifetime.aborted) throw new ServiceFailure("Service attachment closed.");
    if (submitting) throw new ServiceFailure("Awaiting an earlier service request.");
    if (typeof input !== "string" && (input.attachments?.length || input.modelSelection)) {
      throw new ServiceFailure("Service attachments accept text only.");
    }
    const text = typeof input === "string" ? input : input.text;
    submitting = true;
    try {
      if (text.trimStart().startsWith("/")) {
        const command = parseSlashCommand(text.trim());
        if (command?.rawName === "reconnect") {
          if (command.args) throw new ServiceFailure("/reconnect takes no arguments.");
          await reconnect(abortSignal);
          return { ...render(), resetSessionProjection: true };
        }
        if (command?.type === "known" && command.name === "fork") {
          throw new ServiceFailure("This service does not support /fork. Attach to an existing fork with /resume <sessionId>.");
        }
        if (command?.type !== "known" || command.name !== "resume") {
          throw new ServiceFailure("Only /resume, /continue and /reconnect are available while attached.");
        }
        const failure = client.failure();
        if (failure) throw new ServiceFailure(failure);
        if (command.rawName === "continue" && command.args) {
          throw new ServiceFailure("/continue takes no arguments; use /resume <sessionId>.");
        }
        if (!command.args && command.rawName === "resume") return await picker(abortSignal);
        await bind(command.args ? sessionKey(command.args) : undefined, abortSignal);
        return { ...render(), resetSessionProjection: true };
      }
      const receipt = await client.send(current?.snapshot.session, text, abortSignal);
      if (lifetime.aborted) throw new ServiceFailure("Service attachment closed.");
      if (!current) {
        try {
          await bind(receipt.sessionId, lifetime);
        } catch (error) {
          throw new ServiceFailure(`Input ${receipt.status} (${receipt.commandId}); attach ${receipt.sessionId} to inspect.`, { cause: error });
        }
      }
      admission = `Last submission: ${receipt.status} (${receipt.commandId})`;
      return render();
    } catch (error) {
      if (!lifetime.aborted && client.isReadOnly(current?.snapshot.session)) listener?.(render());
      if (error instanceof ServiceFailure) throw error;
      throw new ServiceFailure(terminalError(error), { cause: error });
    } finally {
      submitting = false;
    }
  };
  return {
    pending: () => client.pending(),
    initialResult, getMainSessionId: () => current?.sessionId, submitPrompt, subscribeAttachment,
    slashCommands: [
      { name: "reconnect", usage: "/reconnect", summary: "Reattach the disconnected session without replaying input" },
      { name: "resume", usage: "/resume [sessionId]", summary: "Attach to a service session" },
      { name: "continue", usage: "/continue", summary: "Attach to the latest service session" },
    ],
  };
}

export async function runAttachedTerminal(input: AttachmentInvocation): Promise<number> {
  const { ctx, service, options, deps, version } = input;
  const lifetime = new AbortController();
  let pendingCommand: TerminalClient["pending"] | undefined;
  const disconnect = () => {
    if (lifetime.signal.aborted) return;
    const pending = pendingCommand?.();
    lifetime.abort();
    if (pending) ctx.stderr.write(`${unknownOutcome(pending)}\n`);
  };
  const unregister = registerCliShutdownHandlers({
    cleanup: disconnect, process: deps.shutdownProcess, exitProcess: deps.exitProcess, abort: disconnect,
  });
  try {
    const { workspace, id, latest, listOnly, readOnly, prompt } = route(input);
    // 发现和工作区只在入口解析一次。重连不得从当前环境或最新会话重新选址。
    const endpoint = {
      service: { ...service }, workspace, version, signal: lifetime.signal, fetcher: deps.terminalFetch,
    };
    const client = await connectTerminal({
      ...endpoint, readOnly, listOnly, canCreate: !listOnly && !id && !latest,
      interactive: !listOnly && prompt === undefined,
    });
    pendingCommand = client.pending;
    const json = options.outputFormat ? options.outputFormat === "json" : options.json;
    if (listOnly) {
      const sessions = await client.list(lifetime.signal);
      lifetime.signal.throwIfAborted();
      const lines = sessions.map(({ sessionId, title }) =>
        `${sessionId}\t${stripVTControlCharacters(title).replace(/[\r\n\t]/gu, " ")}`);
      ctx.stdout.write(json ? `${JSON.stringify({ sessions })}\n` : lines.length ? `${lines.join("\n")}\n` : "");
      return 0;
    }
    const target = latest ? await latestSession(client, lifetime.signal) : id;
    if (prompt !== undefined) {
      if (target && !client.canResume) ctx.stderr.write("Service resume unavailable; reading existing projection only.\n");
      const snapshot = target ? await client.read(target, lifetime.signal, true) : undefined;
      const receipt = await client.send(snapshot?.session, prompt);
      lifetime.signal.throwIfAborted();
      const failure = client.failure();
      if (failure) ctx.stderr.write(`${failure}\n`);
      const output = json ? JSON.stringify(receipt) :
        `Service admission: ${receipt.status}; session ${receipt.sessionId}; command ${receipt.commandId}`;
      ctx.stdout.write(`${output}\n`);
      return 0;
    }
    const { pending, ...observer } = await createObserver(client, target, lifetime.signal,
      (observeOnly, handshakeSignal) => connectTerminal({
        ...endpoint, readOnly: observeOnly, handshakeSignal, canCreate: false, interactive: true,
      }));
    pendingCommand = pending;
    const runTui = deps.runTui ?? (await loadTuiRuntime()).runTui;
    lifetime.signal.throwIfAborted();
    return await runTui({
      ...observer, workspaceDirectory: workspace.workspacePath,
      locale: !options.locale || options.locale === "auto" ? options.detectedLocale : options.locale,
      version, noColor: options.noColor, stdin: ctx.stdin, stdout: ctx.stdout, stderr: ctx.stderr,
    });
  } catch (error) {
    if (!lifetime.signal.aborted) ctx.stderr.write(`Error: ${terminalError(error)}\n`);
    return 1;
  } finally {
    unregister();
    disconnect();
  }
}
