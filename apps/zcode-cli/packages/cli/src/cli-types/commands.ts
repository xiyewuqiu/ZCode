import type {
  ConfigureCodingPlanApiKeyOptions,
  InspectZCodeCustomCommandOptions,
  InspectZCodeSkillOptions,
  ListZCodeCustomCommandsOptions,
  ListZCodeSkillsOptions,
  LoginBigmodelCodingPlanOptions,
  LoginZCodeCliOptions,
  LogoutZCodeCliOptions,
} from "@zcode/bootstrap";
import type { PluginsCommandOverrides } from "../plugins-command.js";
import type { BootstrapModule } from "./runtime.js";

export interface CliCommandDependencies extends PluginsCommandOverrides {
  inspectSkill?: (
    options: InspectZCodeSkillOptions,
  ) => ReturnType<BootstrapModule["inspectZCodeSkill"]>;
  listSkills?: (options: ListZCodeSkillsOptions) => ReturnType<BootstrapModule["listZCodeSkills"]>;
  inspectWorkspaceHookTrust?: BootstrapModule["inspectWorkspaceHookTrust"];
  grantWorkspaceHookTrust?: BootstrapModule["grantWorkspaceHookTrust"];
  revokeWorkspaceHookTrustCli?: BootstrapModule["revokeWorkspaceHookTrustCli"];
  inspectCustomCommand?: (
    options: InspectZCodeCustomCommandOptions,
  ) => ReturnType<BootstrapModule["inspectZCodeCustomCommand"]>;
  listCustomCommands?: (
    options: ListZCodeCustomCommandsOptions,
  ) => ReturnType<BootstrapModule["listZCodeCustomCommands"]>;
  loadCustomCommand?: (
    options: InspectZCodeCustomCommandOptions,
  ) => ReturnType<BootstrapModule["loadZCodeCustomCommand"]>;
  // headless 路由和 App 共用保留名判据；测试可注入，避免提前加载 Bootstrap。
  isReservedSlashCommandName?: BootstrapModule["isReservedZCodeSlashCommandName"];
  loginZCodeCli?: (options?: LoginZCodeCliOptions) => ReturnType<BootstrapModule["loginZCodeCli"]>;
  loginBigmodelCodingPlan?: (
    options?: LoginBigmodelCodingPlanOptions,
  ) => ReturnType<BootstrapModule["loginBigmodelCodingPlan"]>;
  configureCodingPlanApiKey?: (
    options: ConfigureCodingPlanApiKeyOptions,
  ) => ReturnType<BootstrapModule["configureCodingPlanApiKey"]>;
  logoutZCodeCli?: (options?: LogoutZCodeCliOptions) => ReturnType<BootstrapModule["logoutZCodeCli"]>;
}
