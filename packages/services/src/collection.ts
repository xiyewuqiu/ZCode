import { ProxyChannel, type CancellationToken, type IChannelServer, type IServerChannel } from "@zcode/rpc";
import { ServiceChannels } from "@zcode/shared";
import type { ServiceDescriptor } from "./descriptors.js";
import { ICredentialService, scopeCredentialServiceForRpc } from "./credential/credential.js";
import { IPromptEnhancerService } from "./prompt-enhancer/promptEnhancer.js";
import {
  createPromptEnhancerChannel,
  type PromptEnhancerAttachment,
} from "./prompt-enhancer/promptEnhancerChannel.js";

export interface ServiceExposurePolicy {
  readonly allowedChannels?: ReadonlySet<string>;
  /** 由窗口 Host 的 attachment registry 校验，增强请求不接受调用方切换连接。 */
  readonly promptEnhancerAttachment?: PromptEnhancerAttachment;
  /** 仅本机 Desktop MessagePort 的发布点可显式开启；网络/远端发布默认拒绝。 */
  readonly credentialStoreRecovery?: "local-desktop";
}

/**
 * ServiceCollection — 服务注册中心
 *
 * 服务端用来注册服务实例，并自动暴露到 ChannelServer。
 */
export class ServiceCollection {
  private readonly _services = new Map<string, unknown>();
  private _lifecycle: "open" | "closing" | "closed" = "open";
  private _activeCalls = 0;
  private _activityRevision = 0;
  private _drain?: PromiseWithResolvers<void>;

  /** 关窗取证不能只看 Agent：RPC 可能仍停在 Task 准备阶段，甚至在 CLI 探测期间进出一次。 */
  get idleRevision(): number | undefined {
    return this._lifecycle === "open" && this._activeCalls === 0 ? this._activityRevision : undefined;
  }

  /** 只跟踪已经进入服务的调用，不代替 CommandInbox、会话写权或连接 owner。 */
  async runWhileOpen<T>(invoke: () => Promise<T>): Promise<T> {
    if (this._lifecycle !== "open") throw new Error("fault.host.draining");
    // 服务可能在返回 Promise 前同步重入关闭；先计入排空，业务异常仍交回原调用者。
    this._activityRevision++;
    this._activeCalls++;
    try {
      return await invoke();
    } finally {
      if (--this._activeCalls === 0) this._drain?.resolve();
    }
  }

  /** 封住注册和频道后再等已接单的调用，否则异步 create 可能在 disposeAll 后才登记终端。 */
  beginClosing(): Promise<void> {
    if (this._lifecycle === "open") this._lifecycle = "closing";
    this._drain ??= Promise.withResolvers<void>();
    if (this._activeCalls === 0) this._drain.resolve();
    return this._drain.promise;
  }

  markClosed(): void {
    this._lifecycle = "closed";
    // 关闭期间回收链仍需按描述符读取资源；真正排空后才撤销最后一份注册表引用。
    this._services.clear();
  }

  get lifecycle(): "open" | "closing" | "closed" {
    return this._lifecycle;
  }

  register<T>(descriptor: ServiceDescriptor<T>, instance: T): this {
    if (this._lifecycle !== "open") {
      throw new Error("Cannot register a service after the execution Host started closing");
    }
    const name = descriptor.channelName;
    // Task、AppControl 等已持有首次装配的 Agent；替换注册值只会让后来的消费者绕开原 owner。
    // 连接自己的权限门面走 exposeOnChannelServer 的 overrides，不回写共享依赖。
    if (
      name === ServiceChannels.ZCodeAgent &&
      this._services.has(name) &&
      this._services.get(name) !== instance
    ) {
      throw new Error("Cannot replace the execution Host's Agent service");
    }
    this._services.set(name, instance);
    return this;
  }

  get<T>(descriptor: ServiceDescriptor<T>): T {
    const instance = this._services.get(descriptor.channelName);
    if (!instance) {
      throw new Error(`Service not registered: ${descriptor.channelName}`);
    }
    return instance as T;
  }

  getOptional<T>(descriptor: ServiceDescriptor<T>): T | undefined {
    return this._services.get(descriptor.channelName) as T | undefined;
  }

  /** 将所有已注册的服务自动暴露为 channel */
  exposeOnChannelServer(
    server: IChannelServer,
    overrides: ReadonlyMap<string, unknown> = new Map(),
    exposurePolicy?: ServiceExposurePolicy,
  ): void {
    if (this.lifecycle !== "open") throw new Error("fault.host.draining");
    // registerChannel 会回调外部代码。校验与发布必须使用同一批连接能力，不能中途退回原 Agent。
    const bindings = new Map(overrides);
    const allowed = exposurePolicy?.allowedChannels && new Set(exposurePolicy.allowedChannels);
    const { promptEnhancerAttachment, credentialStoreRecovery } = exposurePolicy ?? {};
    const agent = this._services.get(ServiceChannels.ZCodeAgent);
    const connectionAgent = bindings.get(ServiceChannels.ZCodeAgent);
    if (
      agent &&
      (!allowed || allowed.has(ServiceChannels.ZCodeAgent)) &&
      (!connectionAgent || connectionAgent === agent)
    ) {
      throw new Error("Agent RPC requires a connection-scoped service");
    }
    const publish = (name: string, channel: IServerChannel): void => {
      // 已发布的频道仍持有实例；清空注册表不能阻止旧连接在排空期间重新启动工作。
      const isOpen = () => this.lifecycle === "open";
      if (!isOpen()) throw new Error("fault.host.draining");
      const executionChannel = name === ServiceChannels.ZCodeAgent || name === ServiceChannels.ZCodeTask ||
        name === ServiceChannels.ZCodeSession || name === ServiceChannels.Bots;
      server.registerChannel(name, {
        // 修复原因（2026-12-27）：显式固定 RPC channel 的泛型返回值；拒绝分支必须仍是 Promise<T>，
        // 否则 TypeScript 会把 Promise<never> 与业务 Promise<T> 推成不兼容的联合返回类型。
        call: <T>(ctx: string, command: string, args?: unknown, token?: CancellationToken): Promise<T> => {
          if (!isOpen()) return Promise.reject<T>(new Error("fault.host.draining"));
          // ProxyChannel 按运行时属性分派。网络入口也不能调用原型、事件或服务级释放方法。
          if (
            typeof command !== "string" || !/^[a-zA-Z]/.test(command) ||
            Object.hasOwn(Object.prototype, command) || /^on[A-Z]/.test(command) ||
            command === "disposeAll" || command === "disposeAllAndWait" ||
            (command === "dispose" && name !== ServiceChannels.Terminal) ||
            (executionChannel && (command === "disposeWorkspace" || command === "releaseSessionsUnderDirectory"))
          ) {
            return Promise.reject<T>(new Error("fault.connection.hostOnly"));
          }
          return this.runWhileOpen(() => channel.call<T>(ctx, command, args, token));
        },
        listen<T>(ctx: string, event: string, args?: unknown) {
          if (!isOpen()) throw new Error("fault.host.draining");
          const subscribe = channel.listen<T>(ctx, event, args);
          return (listener: (value: T) => void) => {
            if (!isOpen()) throw new Error("fault.host.draining");
            return subscribe(listener);
          };
        },
      });
    };
    for (const [channelName, instance] of [...this._services]) {
      if (allowed && !allowed.has(channelName)) continue;
      const selected = bindings.get(channelName) ?? instance;
      if (channelName === IPromptEnhancerService.channelName) {
        // 通用代理会向所有连接广播草稿，并丢弃断连取消令牌。只为增强器绑定请求归属。
        publish(
          channelName,
          createPromptEnhancerChannel(selected as IPromptEnhancerService, promptEnhancerAttachment),
        );
        continue;
      }
      const exposed =
        channelName === ICredentialService.channelName
          ? scopeCredentialServiceForRpc(
              selected as ICredentialService,
              credentialStoreRecovery === "local-desktop",
            )
          : selected;
      publish(channelName, ProxyChannel.fromService<string>(exposed));
    }
  }
}
