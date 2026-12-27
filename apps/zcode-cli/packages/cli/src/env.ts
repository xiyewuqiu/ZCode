import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { config as loadDotenv } from "dotenv";
import { resolveSharedContextIndexRootDir } from "@zcode/shared/node";
import {
  ZCODE_RUNTIME_ENV_KEY,
  buildZCodeToolEnvPassthroughEnv,
  mintStandaloneZCodeCuaBrokerCredentials,
  normalizeZCodeRuntimeEnv,
  sanitizeZCodeRuntimeEnv,
  sanitizeZCodeRuntimeEnvInPlace,
  type ZCodeRuntimeEnv,
} from "@zcode/shared/runtime-env";

export type CliEnv = Record<string, string | undefined>;

/** 只读取启动环境；绝不允许工作区 .env 选择服务或取得终端持有的 bearer。 */
export function terminalServiceEnvironment(env: CliEnv) {
  return {
    token: env.ZCODE_EXTERNAL_API_TOKEN,
    host: env.ZCODE_EXTERNAL_API_HOST,
    port: env.ZCODE_EXTERNAL_API_PORT,
  };
}

export type TerminalServiceEnvironment = ReturnType<typeof terminalServiceEnvironment>;

/** main 的本地资源准备与 run 分派共用此判据。发现失败不是切换执行环境的理由。 */
export function requiresTerminalService(
  { values, positionals }: ReturnType<typeof import("./arguments.js").parseGlobalArgs>,
  service: TerminalServiceEnvironment,
): boolean {
  if (positionals[0] === "attach" || values.service || values["read-only"] ||
      values["workspace-identity"] !== undefined || values["remote-session-id"] !== undefined) return true;
  if (values.standalone || values.enhance !== undefined ||
      (positionals.length && positionals[0] !== "tui")) return false;
  // CI 的裸一次性 prompt/target 不因父进程带了服务配置而改变输出与生命周期。
  if ((values.prompt !== undefined || values.target !== undefined) &&
      values.resume === undefined && !values.continue) return false;
  return service.token !== undefined || service.host !== undefined || service.port !== undefined;
}

export type DotenvLoadResult = {
  error?: Error;
  keys: string[];
  loaded: boolean;
  path?: string;
};

export type LoadCliDotenvOptions = {
  cwd?: string;
  env?: CliEnv;
};

export function prepareCliRuntimeEnv(
  env: CliEnv = process.env,
  argv: readonly string[] = process.argv,
): CliEnv {
  const prepared = {
    ...sanitizeZCodeRuntimeEnv(env),
    ...buildZCodeToolEnvPassthroughEnv(env),
  };
  applyCliRuntimeEnvDefaults(prepared, argv);
  return prepared;
}

export function applyCliRuntimeEnvSanitization(
  env: CliEnv,
  argv: readonly string[] = process.argv,
): void {
  const toolEnvPassthrough = buildZCodeToolEnvPassthroughEnv(env);
  sanitizeZCodeRuntimeEnvInPlace(env);
  Object.assign(env, toolEnvPassthrough);
  applyCliRuntimeEnvDefaults(env, argv);
}

const STANDALONE_CUA_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "win32"]);

/** 规则见 docs/design/v2/cua-standalone-in-process-broker.md「形态判定」。 */
export function mintStandaloneCuaCredentialsIfEligible(input: {
  isProtocol: boolean;
  isPluginHost: boolean;
  platform: NodeJS.Platform;
}): boolean {
  if (input.isProtocol || input.isPluginHost) return false;
  if (!STANDALONE_CUA_PLATFORMS.has(input.platform)) return false;
  return mintStandaloneZCodeCuaBrokerCredentials();
}

export const findDotenv = (startDir: string): string | undefined => {
  let current = resolve(startDir);
  const root = parse(current).root;

  while (true) {
    const candidate = resolve(current, ".env");
    // 用户可能把 .env 当作目录使用（如 ~/.env/modelscope）。
    // existsSync 只检查存在性，不区分文件/目录；必须显式检查 isFile避免 loadDotenv 报错。
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }

    if (current === root) {
      return undefined;
    }

    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
};

export const loadCliDotenv = (options: LoadCliDotenvOptions = {}): DotenvLoadResult => {
  const env = options.env ?? process.env;
  const dotenvPath = findDotenv(options.cwd ?? process.cwd());

  if (!dotenvPath) {
    return {
      keys: [],
      loaded: false,
    };
  }

  // The build used to inline .env values into dist. Loading at the CLI boundary
  // keeps secrets runtime-scoped and lets users rotate .env without rebuilding.
  const result = loadDotenv({
    override: false,
    path: dotenvPath,
    processEnv: env,
    quiet: true,
  });

  if (result.error) {
    return {
      error: result.error,
      keys: [],
      loaded: false,
      path: dotenvPath,
    };
  }

  return {
    keys: Object.keys(result.parsed ?? {}),
    loaded: true,
    path: dotenvPath,
  };
};

// TUI 底栏和增强器早于懒加载的 App 访问索引。先按 --cwd 加载并清洗一次环境，再固定
// 本次命令的工作目录和完整索引根；不能在模型启动或切换会话后重新选择另一份开关。
export function prepareCliWorkspace(deps: {
  cwd?: () => string;
  env?: CliEnv;
  loadDotenv?: typeof loadCliDotenv;
}) {
  const workingDirectory = (deps.cwd ?? process.cwd)();
  const env = deps.env ?? process.env;
  const result = (deps.loadDotenv ?? loadCliDotenv)({ cwd: workingDirectory, env });
  if (result.error) {
    throw new Error(`Failed to load environment file: ${result.path}`, { cause: result.error });
  }
  return { workingDirectory, env, contextIndexRoot: resolveSharedContextIndexRootDir({ env }) };
}

export function shouldLoadCliDotenvForProtocolServer(env: CliEnv): boolean {
  return resolveCliRuntimeEnv(env, process.argv) === "development";
}

function applyCliRuntimeEnvDefaults(env: CliEnv, argv: readonly string[]): void {
  // 只删 bearer 还会把 host/port 留给嵌套 CLI，导致它误发现一份残缺的服务配置。
  // 启动入口已捕获完整目标；dotenv 加载后的第二次清洗也不得把它带回工具环境。
  delete env.ZCODE_EXTERNAL_API_TOKEN;
  delete env.ZCODE_EXTERNAL_API_HOST;
  delete env.ZCODE_EXTERNAL_API_PORT;
  env[ZCODE_RUNTIME_ENV_KEY] = resolveCliRuntimeEnv(env, argv);
  applyBetaStorageDefault(env, argv);
}

function resolveCliRuntimeEnv(env: CliEnv, argv: readonly string[]): ZCodeRuntimeEnv {
  const explicit = normalizeZCodeRuntimeEnv(env[ZCODE_RUNTIME_ENV_KEY]);
  if (explicit) {
    return explicit;
  }

  // CLI 运行时不再读取 NODE_ENV。源码 tsx 入口仍表示本地开发形态，
  // 但该判定来自入口路径，不来自用户 shell 里的 NODE_ENV。
  const entrypoint = (argv[1] ?? "").replace(/\\/g, "/");
  return entrypoint.endsWith(".ts") && entrypoint.includes("packages/cli/src")
    ? "development"
    : "production";
}

function applyBetaStorageDefault(env: CliEnv, argv: readonly string[]): void {
  if (env.ZCODE_STORAGE_DIR?.trim()) return;
  const explicitBeta = env.ZCODE_BETA === "1" || env.ZCODE_ENV === "beta";
  const invokedAsBeta = argv.some((arg) => /(^|[/\\])zcode-beta(?:$|\.)/u.test(arg));
  if (!explicitBeta && !invokedAsBeta) return;
  env.ZCODE_STORAGE_DIR = join(homedir(), ".zcode-beta");
}
