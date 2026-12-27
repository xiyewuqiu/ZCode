// Bootstrap public API surface.

export * from "./app/index.js";
export * from "./auth-login.js";
export {
  inspectZCodeCustomCommand,
  listZCodeCustomCommands,
  loadZCodeCustomCommand,
  type InspectZCodeCustomCommandOptions,
  type ListZCodeCustomCommandsOptions,
  type ZCodeCustomCommandInspection,
} from "./custom-commands.js";
export { createModelAdapter, type CreateModelAdapterOptions } from "./model-factory.js";
export {
  createDefaultProviderEndpointRoutingPort,
  resolveProcessProviderEndpointRoutingPort,
  type CreateDefaultProviderEndpointRoutingPortOptions,
  type ResolveProcessProviderEndpointRoutingPortOptions,
} from "./provider-endpoint-routing.js";
export {
  addZCodePluginMarketplace,
  getZCodePluginsOverview,
  installZCodeMarketplacePlugin,
  listZCodePlugins,
  removeZCodePluginMarketplace,
  resolveZCodePlugins,
  setZCodePluginEnabled,
  uninstallZCodeMarketplacePlugin,
  updateZCodeMarketplacePlugin,
  updateZCodePluginMarketplace,
  validateZCodePluginPath,
  type AddZCodeMarketplaceOptions,
  type InstallZCodeMarketplacePluginOptions,
  type ListZCodePluginsOptions,
  type RemoveZCodeMarketplaceOptions,
  type ResolveZCodePluginsOptions,
  type SetZCodePluginEnabledOptions,
  type SetZCodePluginEnabledResult,
  type UninstallZCodeMarketplacePluginOptions,
  type UpdateZCodeMarketplaceOptions,
  type UpdateZCodeMarketplacePluginOptions,
  type ValidateZCodePluginPathOptions,
  type ZCodeAvailablePluginData,
  type ZCodeInstalledPluginData,
  type ZCodeMarketplaceSummaryData,
  type ZCodeMarketplaceUpdateData,
  type ZCodePluginInstallData,
  type ZCodePluginUpdateData,
  type ZCodePluginsOverviewData,
} from "./plugins.js";
export { runZCodeProtocolAgent } from "./zcode-protocol-entrypoint.js";
// Exposed for the CLI's --output-format stream-json: it needs the same event
// shape the protocol server emits, rather than inventing a second one.
export { mapSessionEvent } from "./zcode-protocol/session-mapper.js";
export { prepareZCodeTelemetryEnv, shutdownZCodeTelemetry } from "./telemetry-bootstrap.js";
export type { SessionTranscriptMessage, SessionTranscriptPart } from "./session-transcript.js";
export { listZCodeSessions, resolveLatestSession } from "./sessions.js";
export {
  inspectZCodeSkill,
  listZCodeSkills,
  type InspectZCodeSkillOptions,
  type ListZCodeSkillsOptions,
  type ZCodeSkillInspection,
} from "./skills.js";
// Exposed for the CLI's headless slash routing: it must decide "is this a real
// custom command?" with the *same* reserved-name gate the app facade's
// customCommandPromptResolver applies, or the two disagree and a reserved name
// reaches the model as literal prompt text. See prompt-command.ts.
export { isReservedZCodeSlashCommandName } from "./slash-command-surface.js";
export {
  grantWorkspaceHookTrust,
  inspectWorkspaceHookTrust,
  revokeWorkspaceHookTrustCli,
  type WorkspaceHookTrustCliItem,
  type WorkspaceHookTrustCliStatus,
  type WorkspaceHookTrustCliTarget,
} from "./workspace-hook-trust-cli.js";

// 嵌入式调用复用产品请求装配，避免来源头与网络配置漂移。
export { createRuntimeAiSdkModelExecutionConfig } from "./model-config.js";
