import { loadBootstrapModule } from "../bootstrap-loader.js";
import type { RunDependencies } from "../cli-types.js";

type DiscoveryDependencies = Pick<
  RunDependencies,
  "cwd" | "env" | "logger" | "listCustomCommands" | "loadCustomCommand"
>;

// TUI 和 headless 每次都读取当前工作区；不缓存列表，也不在全局帮助阶段触发发现。
export async function listWorkspaceCommands(deps: DiscoveryDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.listCustomCommands) {
    return await deps.listCustomCommands({ env, logger: deps.logger, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.listZCodeCustomCommands({ env, logger: deps.logger, workingDirectory });
}

export async function loadWorkspaceCommand(deps: DiscoveryDependencies, name: string) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.loadCustomCommand) {
    return await deps.loadCustomCommand({ env, logger: deps.logger, name, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.loadZCodeCustomCommand({ env, logger: deps.logger, name, workingDirectory });
}
