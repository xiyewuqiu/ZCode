import { parseArgs } from "node:util";

// parseArgs 默认静默保留最后一个同名值。目标、身份和输入不是可覆盖的配置，
// 必须在服务发现和本地启动之前处理；tokens 按规范长名合并 -p / --prompt。
const SINGLE_INTENT_OPTIONS = new Set([
  "cwd", "resume", "workspace-identity", "remote-session-id", "prompt", "target",
]);

export const parseGlobalArgs = (argv: string[]) => {
  const { tokens, ...parsed } = parseArgs({
    tokens: true,
    allowPositionals: true,
    args: argv,
    options: {
      help: {
        short: "h",
        type: "boolean",
      },
      json: {
        type: "boolean",
      },
      "output-format": {
        type: "string",
      },
      "no-color": {
        type: "boolean",
      },
      "no-browser": {
        type: "boolean",
      },
      "browser-use": {
        type: "string",
      },
      "browser-executable": {
        type: "string",
      },
      "browser-state": {
        type: "string",
      },
      "no-browser-state": {
        type: "boolean",
      },
      prompt: {
        short: "p",
        type: "string",
      },
      enhance: {
        type: "string",
      },
      "memory-bench": {
        type: "boolean",
      },
      // attach 是会话子命令；既有 --attach 只表示本地附件。
      service: { type: "boolean" },
      "list-sessions": { type: "boolean" },
      standalone: { type: "boolean" },
      "read-only": { type: "boolean" },
      "workspace-identity": { type: "string" },
      "remote-session-id": { type: "string" },
      attach: {
        multiple: true,
        type: "string",
      },
      cwd: {
        type: "string",
      },
      locale: {
        type: "string",
      },
      resume: {
        type: "string",
      },
      target: {
        type: "string",
      },
      "target-replace": {
        type: "boolean",
      },
      continue: {
        short: "c",
        type: "boolean",
      },
      force: {
        short: "f",
        type: "boolean",
      },
      "toolsearch-mode": { type: "string" },
      "total-tokens-reminder": { type: "string" },
      "agent-always-background": { type: "string" },
      "force-mcs": {
        type: "boolean",
      },
      mode: {
        type: "string",
      },
      verbose: {
        type: "boolean",
      },
      version: {
        short: "v",
        type: "boolean",
      },
      "prepare-storage": { type: "boolean" },
      stdio: {
        type: "boolean",
      },
      surface: {
        type: "string",
      },
      "workflow-mode": {
        type: "string",
      },
      // `zcode plugins` 子命令旗标：strict 解析器要求
      // 在全局注册，run.ts 收集后透传给 plugins-command，不污染其他命令的选项语义。
      all: {
        short: "a",
        type: "boolean",
      },
      available: {
        type: "boolean",
      },
      "keep-data": {
        type: "boolean",
      },
      scope: {
        short: "s",
        type: "string",
      },
      sparse: {
        multiple: true,
        type: "string",
      },
    },
    strict: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || !SINGLE_INTENT_OPTIONS.has(token.name)) continue;
    if (seen.has(token.name)) throw new Error(`Specify --${token.name} only once.`);
    seen.add(token.name);
  }
  return parsed;
};

export type ParsedGlobalArgs = ReturnType<typeof parseGlobalArgs>;

/** 进程准备、Provider 和命令分派只认全局解析后的位置参数，不能把选项值当作子命令。 */
export function parseCliInvocation(argv: readonly string[]) {
  const { args, toolDisallowlist } = extractDisallowedToolsArgs(argv);
  const parsed = parseGlobalArgs(args);
  const [command, action] = parsed.positionals;
  return {
    ...parsed,
    toolDisallowlist,
    helpInvocation: parsed.values.help === true || command === "help",
    planRun: command === "plan" && action === "run",
  };
}

export function explicitlyRequestsTerminalService({ values, positionals }: ParsedGlobalArgs): boolean {
  return positionals[0] === "attach" || values.service === true || values["read-only"] === true ||
    values["workspace-identity"] !== undefined || values["remote-session-id"] !== undefined;
}

/** 在 main 准备本地资源、run 分派任一执行入口前使用同一互斥规则。 */
export function terminalInvocationError(parsed: ParsedGlobalArgs) {
  const { values, positionals } = parsed;
  const [command] = positionals;
  const protocol = command === "app-server" || command === "agent-server";
  const explicit = explicitlyRequestsTerminalService(parsed);
  if (explicit && values.standalone) return "--standalone cannot be combined with service attachment.";
  if (values["list-sessions"] && (!values.service || command !== undefined || values.continue ||
      values.resume !== undefined || values.prompt !== undefined || values.target !== undefined ||
      values.enhance !== undefined)) {
    return "Use --service --list-sessions without a subcommand, resume option or input.";
  }
  if (command === "tui" && positionals.length > 1) return "tui does not accept positional arguments.";
  // 带 tui 的一次性参数曾先命中本地 prompt 分支，绕过普通交互入口的服务发现。
  if (command === "tui" && (values.prompt !== undefined || values.target !== undefined)) {
    return "tui cannot be combined with --prompt or --target.";
  }
  if ((values.stdio || values["prepare-storage"]) && !protocol) {
    return "--stdio and --prepare-storage require app-server or agent-server.";
  }
  if (command !== undefined && command !== "tui" && command !== "attach") {
    if (values.resume !== undefined || values.continue) {
      return "--resume and --continue require a prompt, target or TUI without other subcommands.";
    }
    if (values.prompt !== undefined || values.target !== undefined) {
      return `${command === "plan" ? "plan" : "A subcommand"} cannot be combined with --prompt or --target.`;
    }
    if (explicit || values.standalone) return "Execution mode requires a prompt, target or TUI.";
  }
  if (values.resume !== undefined && !values.resume.trim()) return "--resume requires a non-empty session ID.";
  if (values.resume !== undefined && values.continue) return "--resume and --continue cannot be used together.";
  if (values.enhance !== undefined && (values.resume !== undefined || values.continue)) {
    return "--resume and --continue require a prompt, target or TUI without other subcommands.";
  }
  return undefined;
}

/** 入口与命令路由复用同一参数定义，不能把 prompt/cwd 的值误当成协议命令。 */
export function isProtocolServerInvocation(argv: string[]): boolean {
  try {
    const parsed = parseGlobalArgs(argv);
    return (
      parsed.values.prompt === undefined &&
      parsed.values.enhance === undefined &&
      parsed.values.target === undefined &&
      !parsed.values.help &&
      !parsed.values.version &&
      (parsed.positionals[0] === "app-server" || parsed.positionals[0] === "agent-server")
    );
  } catch {
    // 无效参数由 run 格式化；明确的协议命令仍保护 stdout。
    return argv[0] === "app-server" || argv[0] === "agent-server";
  }
}

const DISALLOWED_TOOLS_FLAGS = new Set(["--disallowedTools", "--disallowed-tools"]);

export const extractDisallowedToolsArgs = (
  argv: readonly string[],
): { args: string[]; toolDisallowlist?: readonly string[] } => {
  const args: string[] = [];
  const values: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equalsMatch = arg.match(/^(--disallowedTools|--disallowed-tools)=(.*)$/);
    if (equalsMatch) {
      values.push(equalsMatch[2] ?? "");
      continue;
    }

    if (!DISALLOWED_TOOLS_FLAGS.has(arg)) {
      args.push(arg);
      continue;
    }

    let consumed = false;
    while (index + 1 < argv.length && !isCliOptionToken(argv[index + 1])) {
      values.push(argv[index + 1]);
      index += 1;
      consumed = true;
    }
    if (!consumed) {
      throw new Error(`${arg} requires at least one tool.`);
    }
  }

  return {
    args,
    toolDisallowlist: normalizeCliToolRuleList(values),
  };
};

const isCliOptionToken = (value: string): boolean => value === "--" || /^-[^-]?|^--/.test(value);

const normalizeCliToolRuleList = (values: readonly string[]): readonly string[] | undefined => {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    for (const part of splitCliToolRules(value)) {
      const rule = normalizeCliToolRule(part);
      if (!rule || seen.has(rule)) continue;
      seen.add(rule);
      normalized.push(rule);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
};

const splitCliToolRules = (value: string): readonly string[] => {
  const rules: string[] = [];
  let current = "";
  let inToolArgs = false;
  const flush = () => {
    const rule = current.trim();
    if (rule) rules.push(rule);
    current = "";
  };

  for (const char of value) {
    switch (char) {
      case "(":
        inToolArgs = true;
        current += char;
        break;
      case ")":
        inToolArgs = false;
        current += char;
        break;
      case ",":
        if (inToolArgs) {
          current += char;
        } else {
          flush();
        }
        break;
      case " ":
        if (inToolArgs) {
          current += char;
        } else {
          flush();
        }
        break;
      default:
        current += char;
        break;
    }
  }
  flush();
  return rules;
};

const normalizeCliToolRule = (rule: string): string => {
  if (!rule) return "";
  if (rule === "web_search") return "WebSearch";
  if (rule.startsWith("web_search(")) return `WebSearch${rule.slice("web_search".length)}`;
  return rule;
};
