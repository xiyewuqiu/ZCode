// 包根只转发这份显式清单。装配内部直接引用具体端口，避免经入口回到 create-app。
export { createZCodeApp } from "./create-app.js";
export type {
  ListZCodeSessionsOptions,
  PromptInput,
  ResolveLatestSessionOptions,
  ResumeOptions,
  RunZCodeProtocolAgentOptions,
  SendInputOptions,
  SendInputResult,
  SetLocaleResult,
  SteerTurnOptions,
  SubmitPromptOptions,
  UserPromptInput,
  ZCodeApp,
  ZCodeAppOptions,
  ZCodeModelOption,
} from "./types.js";

// CLI/TUI 的共享服务访问器与进程级资源装配，由调用方决定何时初始化。
export {
  createCliServices,
  type CliContextService,
  type CliPromptEnhancerService,
  type CliServices,
  type CreateCliServicesInput,
  type PromptEnhanceEventSource,
} from "./cli-services.js";
export {
  startProcessProviderRegistryRuntime,
  type ProcessProviderRegistryRuntimeOptions,
} from "./process-provider-registry-runtime.js";
export {
  createOfficialPluginPreparation,
  type OfficialPluginPreparation,
} from "./bundled-plugins.js";
