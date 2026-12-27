import type { Logger } from "@zcode/contracts";
import type { CliCommandDependencies } from "./cli-types/commands.js";
import type { BootstrapModule, CliRuntimeDependencies } from "./cli-types/runtime.js";
import type { CliSessionDependencies } from "./cli-types/session.js";
import type { CliEnv } from "./env.js";

export type { BootstrapModule } from "./cli-types/runtime.js";
export type {
  CliModeState,
  CliPermissionMode,
  CliResumeRequest,
  CliRuntimeMode,
  CliTargetRequest,
  ModeCapableApp,
} from "./cli-types/session.js";

/** 所有入口共用一份注入对象；分组只划分类型，不创建新的运行时容器。 */
export interface RunDependencies
  extends CliRuntimeDependencies, CliCommandDependencies, CliSessionDependencies {
  cwd?: () => string;
  env?: CliEnv;
  logger?: Logger;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  userConfigPath?: string;
}

/** 轻量命令只声明实际读取的端口，保留单独调用时按需加载 Bootstrap 的注入点。 */
export type CommandDependencies<K extends keyof RunDependencies> = Pick<RunDependencies, K> & {
  loadBootstrapModule?: () => Promise<BootstrapModule>;
};
