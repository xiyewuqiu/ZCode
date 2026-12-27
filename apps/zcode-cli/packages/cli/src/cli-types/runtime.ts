import type {
  createManagedCdpBrowserRuntime,
  ManagedCdpBrowserRuntimeOptions,
} from "@zcode/adapters/browser";
import type {
  CliPromptEnhancerService,
  CliServices,
  CreateCliServicesInput,
  CreateDefaultProviderEndpointRoutingPortOptions,
  CreateModelAdapterOptions,
  RunZCodeProtocolAgentOptions,
  ZCodeAppOptions,
} from "@zcode/bootstrap";
import type { DotenvLoadResult, LoadCliDotenvOptions, TerminalServiceEnvironment } from "../env.js";
import type { CliShutdownProcess } from "../shutdown.js";

export type BootstrapModule = typeof import("@zcode/bootstrap");
type AppCreation = ReturnType<BootstrapModule["createZCodeApp"]>;

export interface CliRuntimeDependencies {
  /** 只供终端 HTTP 适配器使用，不放进工具环境或工作区 .env。 */
  terminalService?: TerminalServiceEnvironment;
  terminalFetch?: typeof fetch;
  /** CLI/TUI 唯一的共享服务访问器工厂；缺省取 bootstrap 的 createCliServices。 */
  createCliServices?: (input: CreateCliServicesInput) => CliServices;
  /** 共享 Prompt Enhancer 实例；由组合根/嵌入方注入，CLI 不重复实现模型请求。 */
  promptEnhancerService?: CliPromptEnhancerService;
  protocolLifecycle?: RunZCodeProtocolAgentOptions["lifecycle"];
  protocolInput?: NodeJS.ReadableStream;
  runZCodeProtocolAgent?: (options?: RunZCodeProtocolAgentOptions) => Promise<void>;
  createManagedCdpBrowserRuntime?: (
    options?: ManagedCdpBrowserRuntimeOptions,
  ) => ReturnType<typeof createManagedCdpBrowserRuntime>;
  createModelAdapter?: (
    options?: CreateModelAdapterOptions,
  ) => ReturnType<BootstrapModule["createModelAdapter"]>;
  createProviderEndpointRoutingPort?: (
    options: CreateDefaultProviderEndpointRoutingPortOptions,
  ) => ReturnType<BootstrapModule["createDefaultProviderEndpointRoutingPort"]>;
  // 嵌入调用方可以同步提供 App，也可以与默认 Bootstrap 一样异步创建。
  createZCodeApp?: (options?: ZCodeAppOptions) => Awaited<AppCreation> | AppCreation;
  /** stream-json 与协议服务共用事件映射；自带 App 的调用方无需为此加载整个 Bootstrap。 */
  mapSessionEvent?: BootstrapModule["mapSessionEvent"];
  loadDotenv?: (options?: LoadCliDotenvOptions) => DotenvLoadResult;
  prepareZCodeTelemetryEnv?: BootstrapModule["prepareZCodeTelemetryEnv"];
  startProcessProviderRegistryRuntime?: BootstrapModule["startProcessProviderRegistryRuntime"];
  shutdownZCodeTelemetry?: BootstrapModule["shutdownZCodeTelemetry"];
  exitProcess?: (code: number) => void;
  shutdownCleanupTimeoutMs?: number;
  shutdownProcess?: CliShutdownProcess;
}
