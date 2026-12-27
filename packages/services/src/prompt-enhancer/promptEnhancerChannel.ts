import {
  Emitter,
  proxyMethodNotFoundMessage,
  type CancellationToken,
  type Event,
  type IDisposable,
  type IServerChannel,
} from "@zcode/rpc";
import {
  isRemoteWorkspaceIdentity,
  type PromptEnhanceRequest,
  type PromptEnhanceStreamEvent,
  type WindowHostAttachmentScope,
} from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IPromptEnhancerService } from "./promptEnhancer.js";

export interface PromptEnhancerAttachment {
  readonly kind: WindowHostAttachmentScope["kind"];
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
}

function bindRequest(request: PromptEnhanceRequest, attachment?: PromptEnhancerAttachment): PromptEnhanceRequest {
  if (!request?.requestId?.trim()) throw new Error("prompt_enhance_invalid_request");
  // Source Server / 独立 Web 没有窗口 attachment，沿用其入口已映射的地址。
  if (!attachment) return request;
  const identity = request.workspaceIdentity?.trim();
  const session = request.remoteSessionId?.trim();
  if (attachment.kind === "local") {
    if (session || (identity && isRemoteWorkspaceIdentity(identity))) {
      throw new Error("prompt_enhance_service_unavailable");
    }
    return request;
  }
  const workspaceIdentity = attachment.workspaceIdentity?.trim();
  const remoteSessionId = attachment.remoteSessionId?.trim();
  if (
    attachment.kind !== "remote" || !workspaceIdentity || !remoteSessionId ||
    (identity && identity !== workspaceIdentity) || (session && session !== remoteSessionId)
  ) {
    throw new Error("prompt_enhance_service_unavailable");
  }
  // 旧调用方可省略地址，但不能改写 registry 批准的绑定。受管 worktree 的 cwd 不是项目根。
  return { ...request, workspaceIdentity, remoteSessionId };
}

interface RequestOwner {
  events: Emitter<PromptEnhanceStreamEvent>;
  cancelled: boolean;
}

// 多个端口可能共用一个上游代理。保留原 requestId，但在订阅前排除同 id 的并发冒领。
const ownersByService = new WeakMap<IPromptEnhancerService, Map<string, RequestOwner>>();

/** 每次 RPC 发布独占事件出口；断开时 ChannelServer 的调用令牌只撤销原连接的原请求。 */
export function createPromptEnhancerChannel(
  service: IPromptEnhancerService,
  attachment?: PromptEnhancerAttachment,
): IServerChannel {
  const owners = ownersByService.get(service) ?? new Map<string, RequestOwner>();
  ownersByService.set(service, owners);
  const events = new Emitter<PromptEnhanceStreamEvent>();

  async function cancel(requestId: string, owner = owners.get(requestId)): Promise<void> {
    if (!owner || owner.events !== events || owners.get(requestId) !== owner || owner.cancelled) return;
    owner.cancelled = true;
    await service.cancel(requestId);
  }

  async function enhance(input: PromptEnhanceRequest, token?: CancellationToken): Promise<void> {
    const request = bindRequest(input, attachment);
    const { requestId } = request;
    if (token?.isCancellationRequested) throw new Error("cancelled");
    if (owners.has(requestId)) throw new Error("prompt_enhance_duplicate_request");
    const owner = { events, cancelled: false };
    owners.set(requestId, owner);
    let started = false;
    let subscription: IDisposable | undefined;
    let cancellation: IDisposable | undefined;
    const release = () => {
      if (owners.get(requestId) === owner) owners.delete(requestId);
      cancellation?.dispose();
      subscription?.dispose();
    };
    try {
      subscription = service.onDidEnhanceEvent((event) => {
        if (event.requestId !== requestId || owners.get(requestId) !== owner) return;
        if (owner.cancelled && (event.type !== "error" || event.message !== "cancelled")) return;
        // 参数校验可在 started 前失败；其余帧必须在本代 started 和唯一终态之间。
        if (event.type === "started") {
          if (started) return;
          started = true;
        } else if (!started && event.type !== "error") return;
        if (event.type === "done" || event.type === "error") release();
        events.fire(event);
      });
      cancellation = token?.onCancellationRequested(() => {
        void cancel(requestId, owner).catch(() => {
          createServiceLogger("prompt-enhancer").warn(undefined, "连接关闭后取消增强请求失败");
        });
        release();
      });
      await service.enhance(request);
    } finally {
      // 远端 cancel/reject 和旧调用的 finally 可以迟于同 id 的下一次 started。
      release();
    }
  }

  // Emitter 的 Set 只按回调去重，旧句柄仍能删掉新注册；分发快照也可能已包含被替换的回调。
  const subscriptions = new WeakMap<(event: PromptEnhanceStreamEvent) => void, IDisposable>();
  const subscribe: Event<PromptEnhanceStreamEvent> = (listener) => {
    subscriptions.get(listener)?.dispose();
    const current = events.event((event) => {
      if (subscriptions.get(listener) === current) listener(event);
    });
    subscriptions.set(listener, current);
    return { dispose() {
      if (subscriptions.get(listener) !== current) return;
      subscriptions.delete(listener);
      current.dispose();
    } };
  };

  return {
    listen<T>(_ctx: string, event: string): Event<T> {
      if (event !== "onDidEnhanceEvent") throw new Error(`Event not found: ${event}`);
      return subscribe as Event<T>;
    },
    async call<T>(_ctx: string, command: string, args?: unknown[], token?: CancellationToken): Promise<T> {
      if (command === "enhance") await enhance(args?.[0] as PromptEnhanceRequest, token);
      else if (command === "cancel") await cancel(args?.[0] as string);
      else throw new Error(proxyMethodNotFoundMessage(command));
      return undefined as T;
    },
  };
}
