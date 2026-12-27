import type { CommandDependencies } from "../cli-types.js";

type DiscoveryDependencies = CommandDependencies<
  "cwd" | "env" | "logger" | "listCustomCommands" | "loadCustomCommand"
>;

// TUI 和 headless 每次都读取当前工作区；不缓存列表，也不在全局帮助阶段触发发现。
export async function listWorkspaceCommands(deps: DiscoveryDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  const bootstrap = deps.loadBootstrapModule ?? (() => import("@zcode/bootstrap"));
  const listCustomCommands =
    deps.listCustomCommands ?? (await bootstrap()).listZCodeCustomCommands;
  return await listCustomCommands({ env, logger: deps.logger, workingDirectory });
}

export async function loadWorkspaceCommand(deps: DiscoveryDependencies, name: string) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  const bootstrap = deps.loadBootstrapModule ?? (() => import("@zcode/bootstrap"));
  const loadCustomCommand = deps.loadCustomCommand ?? (await bootstrap()).loadZCodeCustomCommand;
  return await loadCustomCommand({ env, logger: deps.logger, name, workingDirectory });
}
