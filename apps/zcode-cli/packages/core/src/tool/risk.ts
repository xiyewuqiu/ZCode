// ============================================================
// Tool Risk - 执行入口的静态风险分级（Wave 1.6）
// ============================================================
// 规格：docs/specs/tool-risk-reflect.md（对应 docs/specs/desktop-agent-evolution.md §6 Wave 1.6）。
//
// 这个模块是**纯函数**：无文件/网络 IO、无模型调用、无随机性、无时钟依赖。风险分级不替代
// permission 决策矩阵（core/src/permission/*），只回答两个问题：
//   1. 这次调用的静态风险是 low / medium / high；
//   2. 是否必须在执行入口补一段具体的 justification。
// 放行与否仍由现有 permission matrix 决定；低/中风险不改变任何现有行为。

export type ToolRiskLevel = "low" | "medium" | "high";

export interface ToolRiskInput {
  toolName: string;
  input: unknown;
  /** 工作区根；只有提供时才能判断「写到工作区外」。 */
  workspaceDirectory?: string | undefined;
  /**
   * 受信的额外写根（如项目 Memory 根）：落在这些根内的写入不算越界写，
   * 但系统目录规则仍优先。用于 Memory extraction 等内部执行器的 Write/Edit。
   */
  allowedWriteRoots?: readonly string[] | undefined;
}

export interface ToolRiskAssessment {
  level: ToolRiskLevel;
  /** 命中的规则 id，按规则表顺序去重；空数组表示 low。 */
  reasons: string[];
  requiresJustification: boolean;
}

/** 恰好 20 条启发式；顺序即 reasons 的输出顺序，测试按同一张表逐条钉死。 */
export const TOOL_RISK_RULE_IDS = [
  "recursive-force-delete", "bulk-delete-tooling", "disk-overwrite", "system-directory-write",
  "outside-workspace-write", "sensitive-file-read", "secret-exfiltration", "git-reset-hard",
  "git-clean-force", "git-force-push", "git-discard-uncommitted", "sudo-escalation",
  "permission-ownership-change", "remote-command-execution", "package-publish", "database-destructive",
  "remote-script-pipe", "download-and-execute", "encoded-payload-execution", "dangerous-shell-redirection",
] as const;

export type ToolRiskRuleId = (typeof TOOL_RISK_RULE_IDS)[number];

export const MIN_JUSTIFICATION_LENGTH = 25;
export const TOOL_JUSTIFICATION_FIELD_NAME = "justification";
export const INVALID_TOOL_JUSTIFICATION_MESSAGE = 'Tool input field "justification" must be a string.';

/**
 * 只对内置的写/执行/读文件工具做 justification 摘除与风险分级。
 *
 * 为什么不扩展到所有工具：MCP server 的入参完全是第三方 schema，可能正好有一个业务字段叫
 * `justification`（或把整段参数当命令传给远端）。把 ZCode 的保留字段套到 MCP 上会改写第三方入参。
 */
const RISK_ASSESSED_TOOL_NAMES = new Set(["bash", "write", "edit", "applypatch", "read", "noderepl", "js"]);

export function isRiskAssessedTool(toolName: string): boolean {
  return RISK_ASSESSED_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

// ============================================================
// justification：读取 / 摘除 / 校验
// ============================================================

export type ToolJustificationInspection =
  | { status: "ok"; input: unknown; justification: string | undefined }
  | { status: "invalid"; input: unknown; message: string };

/**
 * 从模型入参里读出 `justification` 并从执行入参里摘掉。
 *
 * 与 Wave 0.1 的 `intent` 同一形态：顶层字符串、集中读取、摘除后 handler/MCP server 看不到；
 * 字符串入参解析后仍以 JSON 字符串返回，绝不把字符串入参整体强转成对象。
 */
export function extractToolJustification(toolName: string, input: unknown): ToolJustificationInspection {
  if (!isRiskAssessedTool(toolName)) return { status: "ok", input, justification: undefined };
  const record = asInputRecord(input);
  if (!record || !Object.hasOwn(record, TOOL_JUSTIFICATION_FIELD_NAME)) return { status: "ok", input, justification: undefined };
  const raw = record[TOOL_JUSTIFICATION_FIELD_NAME];
  if (typeof raw !== "string") return { status: "invalid", input, message: INVALID_TOOL_JUSTIFICATION_MESSAGE };
  const rest = { ...record };
  delete rest[TOOL_JUSTIFICATION_FIELD_NAME];
  const restInput = typeof input === "string" ? JSON.stringify(rest) : rest;
  const trimmed = raw.trim();
  return { status: "ok", input: restInput, justification: trimmed.length === 0 ? undefined : trimmed };
}

export type ToolJustificationFailure = "missing" | "too_short" | "hollow";
export type ToolJustificationValidation =
  | { valid: true }
  | { valid: false; failure: ToolJustificationFailure };

/** 空洞词：单独出现或整句只由这些词组成时不算理由。 */
const HOLLOW_JUSTIFICATION_WORDS = new Set([
  "yes", "y", "yeah", "ok", "okay", "sure", "fine", "confirm", "confirmed", "approve", "approved",
  "agree", "agreed", "proceed", "lgtm", "同意", "确认", "可以", "好", "好的", "行", "没问题", "是", "对",
]);

/** 去掉标点/符号/空白后的“实质内容”，用于拒绝 `ok ok ok…` 这类凑长度的答案。 */
const HOLLOW_JUSTIFICATION_CORE = new Set(["doit", "goahead", "goaheadanddoit", "justdoit"]);
const HOLLOW_WORDS_BY_LENGTH = [...HOLLOW_JUSTIFICATION_WORDS].sort((a, b) => b.length - a.length);

export function validateToolJustification(value: string | undefined): ToolJustificationValidation {
  if (value === undefined) return { valid: false, failure: "missing" };
  const trimmed = value.trim();
  if (trimmed.length < MIN_JUSTIFICATION_LENGTH) return { valid: false, failure: "too_short" };
  const core = trimmed.replace(/[\p{P}\p{S}\s]+/gu, "").toLowerCase();
  if (core.length === 0 || HOLLOW_JUSTIFICATION_CORE.has(core) || isOnlyHollowWords(core)) {
    return { valid: false, failure: "hollow" };
  }
  const tokens = trimmed.toLowerCase().split(/[\p{P}\p{S}\s]+/u).filter((token) => token.length > 0);
  const hollow = tokens.length > 0 && tokens.every((token) => HOLLOW_JUSTIFICATION_WORDS.has(token));
  return hollow ? { valid: false, failure: "hollow" } : { valid: true };
}

/** 中文/连写没有空格分词：`同意同意同意…` 剥完所有空洞词后为空，同样按空洞处理。 */
function isOnlyHollowWords(core: string): boolean {
  let remainder = core;
  while (remainder.length > 0) {
    const matched = HOLLOW_WORDS_BY_LENGTH.find((word) => remainder.startsWith(word));
    if (matched === undefined) return false;
    remainder = remainder.slice(matched.length);
  }
  return true;
}

/** 模型可见的高风险拦截正文：缺什么字段、多长、禁止什么词、之后会发生什么。 */
export function createJustificationRequiredMessage(assessment: ToolRiskAssessment): string {
  const ids = assessment.reasons.length > 0 ? assessment.reasons.join(", ") : "unknown";
  return (
    `High-risk tool call blocked by static risk rules: ${ids}. ` +
    `Add a top-level "justification" string (at least ${MIN_JUSTIFICATION_LENGTH} characters) that states ` +
    `the concrete goal, the exact target, and why the risk is acceptable. ` +
    `Vague answers such as "yes", "ok" or "同意" are rejected. ` +
    `Then retry the same call; it still goes through the normal permission check.`
  );
}

const JUSTIFICATION_FAILURE_TEXT: Record<ToolJustificationFailure, string> = {
  missing: 'No "justification" was provided.',
  too_short: `The "justification" is too short; write at least ${MIN_JUSTIFICATION_LENGTH} characters.`,
  hollow: 'The "justification" is not specific; vague words such as "yes", "ok" or "同意" are rejected.',
};

export function describeJustificationFailure(failure: ToolJustificationFailure): string {
  return JUSTIFICATION_FAILURE_TEXT[failure];
}

// ============================================================
// 风险分级主入口
// ============================================================

interface RuleHit {
  id: ToolRiskRuleId;
  level: ToolRiskLevel;
}

interface CommandFacts {
  /** 原始命令（保留大小写，路径判断需要）。 */
  raw: string;
  /** 按 `&&` / `||` / `;` / `|` / 换行切开的命令段，每段是去引号后的词。 */
  segments: string[][];
  /** 解析起点（嵌套 payload 继承外层 shell 当前 cwd）；undefined 表示工作区未知。 */
  cwd: ResolvedPath | undefined;
}

export function assessToolRisk(request: ToolRiskInput): ToolRiskAssessment {
  const toolName = request.toolName.trim().toLowerCase();
  const record = asInputRecord(request.input);
  const workspace = normalizeWorkspace(request.workspaceDirectory);
  const allowedWriteRoots = normalizeAllowedWriteRoots(request.allowedWriteRoots, workspace);
  const command = toolName === "bash" ? readStringField(record, "command") : undefined;
  const code = toolName === "noderepl" || toolName === "js" ? readStringField(record, "code") : undefined;
  // 嵌套 shell（bash -c / cmd /c / powershell -Command）的 payload 也要过同一组规则；
  // 否则 `bash -c "rm -rf /"` 只被当成外层 bash，20 条命令规则全部漏掉。payload 继承外层当前 cwd。
  const factsList = command === undefined ? [] : expandCommandFacts(analyzeCommand(command, workspace));
  const writePaths = collectWritePaths(toolName, record);
  const readPaths = collectReadPaths(toolName, record);
  const anyFacts = (check: (facts: CommandFacts) => boolean): boolean => factsList.some(check);
  const hits: RuleHit[] = [];
  const hit = (id: ToolRiskRuleId, level: ToolRiskLevel = "high"): void => {
    hits.push({ id, level });
  };

  // 1–3. 破坏性文件系统操作
  if (anyFacts(hasRecursiveForceDelete)) hit("recursive-force-delete");
  if (anyFacts((facts) => BULK_DELETE_PATTERN.test(facts.raw))) hit("bulk-delete-tooling");
  if (anyFacts(hasDiskOverwrite)) hit("disk-overwrite");

  // 4–5. 写入边界：系统目录优先判断；工作区外只在提供 workspaceDirectory 时可判。
  if (
    writePaths.some((path) => isSystemPath(resolvePath(path, workspace).text)) ||
    anyFacts((facts) => bashMutationTargets(facts).some((target) => isSystemPath(target.resolved.text)))
  ) hit("system-directory-write");
  if (
    workspace &&
    (hasOutsideWorkspaceWrite(writePaths, undefined, workspace, allowedWriteRoots) ||
      anyFacts((facts) => hasOutsideWorkspaceWrite([], facts, workspace, allowedWriteRoots)))
  ) hit("outside-workspace-write");

  // 6–7. 凭据读取与外传
  if (readPaths.some((path) => isSensitivePath(path)) || anyFacts(hasSensitiveRead)) hit("sensitive-file-read");
  if (anyFacts(hasSecretExfiltration)) hit("secret-exfiltration");

  // 8–11. Git（嵌套 payload 里的 git 命令同样要判）
  for (const facts of factsList) for (const segment of facts.segments) {
    const git = parseGit(segment);
    if (!git) continue;
    if (git.subcommand === "reset" && git.args.includes("--hard")) hit("git-reset-hard");
    if (git.subcommand === "clean" && hasShortFlag(git.args, "f")) hit("git-clean-force");
    if (git.subcommand === "push" && hasForcePushFlag(git.args)) hit("git-force-push");
    if (isGitDiscardUncommitted(git)) hit("git-discard-uncommitted", "medium");
  }

  // 12. 提权
  if (anyFacts(hasPrivilegeEscalation)) hit("sudo-escalation");

  // 13. 权限/所有权修改：递归或落在系统目录/工作区根时升级为 high。
  let permissionLevel: ToolRiskLevel | undefined;
  for (const facts of factsList) {
    const level = assessPermissionChange(facts, workspace);
    if (level === "high") { permissionLevel = "high"; break; }
    if (level !== undefined) permissionLevel = level;
  }
  if (permissionLevel) hit("permission-ownership-change", permissionLevel);

  // 14–16. 远程执行、包发布、破坏性 SQL
  if (anyFacts(hasRemoteCommandExecution)) hit("remote-command-execution");
  if (anyFacts(hasPackagePublish)) hit("package-publish");
  if (anyFacts((facts) => hasDatabaseDestructive(facts.raw, true)) ||
      (code && hasDatabaseDestructive(code, false))) hit("database-destructive");

  // 17–20. 下载/编码执行与危险重定向
  if (anyFacts((facts) => REMOTE_SCRIPT_PIPE_PATTERNS.some((pattern) => pattern.test(facts.raw)))) {
    hit("remote-script-pipe");
  }
  if (anyFacts(hasDownloadAndExecute)) hit("download-and-execute");
  if (anyFacts((facts) => ENCODED_PAYLOAD_PATTERNS.some((pattern) => pattern.test(facts.raw))) ||
      (code && ENCODED_PAYLOAD_PATTERNS.some((pattern) => pattern.test(code)))) hit("encoded-payload-execution");
  if (anyFacts(hasDangerousRedirection)) hit("dangerous-shell-redirection");

  return finalizeAssessment(hits);
}

function finalizeAssessment(hits: RuleHit[]): ToolRiskAssessment {
  const levels = new Map<ToolRiskRuleId, ToolRiskLevel>();
  for (const { id, level } of hits) if (riskRank(level) > riskRank(levels.get(id) ?? "low")) levels.set(id, level);
  const reasons = TOOL_RISK_RULE_IDS.filter((id) => levels.has(id));
  const level = reasons.reduce<ToolRiskLevel>(
    (acc, id) => (riskRank(levels.get(id)!) > riskRank(acc) ? levels.get(id)! : acc), "low");
  return { level, reasons, requiresJustification: level === "high" };
}

function riskRank(level: ToolRiskLevel): number {
  return level === "high" ? 2 : level === "medium" ? 1 : 0;
}

// ============================================================
// 输入/路径工具
// ============================================================

function asInputRecord(input: unknown): Record<string, unknown> | undefined {
  if (typeof input !== "string") return isRecord(input) ? input : undefined;
  try {
    const parsed: unknown = JSON.parse(input);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

interface ResolvedPath {
  /** 归一化后的路径文本（`/` 分隔；Windows 盘符保留 `c:`）。 */
  text: string;
  absolute: boolean;
  windows: boolean;
}

function normalizeWorkspace(workspaceDirectory: string | undefined): ResolvedPath | undefined {
  if (typeof workspaceDirectory !== "string" || workspaceDirectory.trim().length === 0) return undefined;
  const resolved = resolvePath(workspaceDirectory, undefined);
  return resolved.absolute ? resolved : undefined;
}

function normalizeAllowedWriteRoots(
  rawRoots: readonly string[] | undefined,
  workspace: ResolvedPath | undefined,
): ResolvedPath[] {
  const roots: ResolvedPath[] = [];
  for (const raw of rawRoots ?? []) {
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    const resolved = resolvePath(raw, workspace);
    if (resolved.absolute) roots.push(resolved);
  }
  return roots;
}

/**
 * 解析并归一化路径：去掉 `.`、消解 `..`，保留盘符/根/`~`。
 * 不做文件系统访问（不 realpath、不判断符号链接），同一输入在任何机器上结果一致。
 */
function resolvePath(raw: string, workspace: ResolvedPath | undefined): ResolvedPath {
  const parsed = parsePath(raw.trim().replace(/^['"]|['"]$/g, ""));
  // 相对路径按工作区解析；`..` 必须在前缀加入之后再消解，否则 `/work/../escape` 会被误判为工作区内。
  return parsed.absolute || !workspace ? parsed : parsePath(`${workspace.text}/${parsed.rest}`);
}

interface ParsedPath extends ResolvedPath {
  /** 相对于根/盘符的部分，join 工作区时需要。 */
  rest: string;
  parts: string[];
}

function parsePath(raw: string): ParsedPath {
  const slashed = raw.replace(/\\/g, "/");
  const drive = /^([a-zA-Z]:)(\/|$)/.exec(slashed);
  if (drive) return buildPath(`${drive[1]!.toLowerCase()}/`, slashed.slice(drive[0].length), true, true);
  if (slashed.startsWith("//")) return buildPath("//", slashed.slice(2), true, true);
  if (slashed.startsWith("/")) return buildPath("/", slashed.slice(1), true, false);
  if (/^~(?:\/|$)/.test(slashed)) return buildPath("~/", slashed.replace(/^~\/?/, ""), true, false);
  return buildPath("", slashed, false, false);
}

function buildPath(prefix: string, rest: string, absolute: boolean, windows: boolean): ParsedPath {
  const parts: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") parts.push(segment);
    else if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
    else if (!absolute) parts.push("..");
  }
  const text = `${prefix}${parts.join("/")}`.replace(/(.)\/$/u, "$1");
  return { text, absolute, windows, rest: parts.join("/"), parts };
}

function comparablePath(path: ResolvedPath): string {
  return path.windows ? path.text.toLowerCase() : path.text;
}

function isWithinRoot(target: ResolvedPath, root: ResolvedPath): boolean {
  if (!target.absolute || !root.absolute) return false;
  const child = comparablePath(target);
  const parent = comparablePath(root).replace(/\/$/, "");
  return child === parent || child.startsWith(`${parent}/`);
}

function isSystemPath(text: string): boolean {
  const lower = text.toLowerCase();
  if (lower === "/" || /^[a-z]:\/?$/u.test(lower)) return true;
  if (/^[a-z]:\/(windows|program files|program files \(x86\)|programdata|system32)(\/|$)/u.test(lower)) return true;
  return /^\/(etc|usr|bin|sbin|lib|lib64|boot|dev|proc|sys|var|private\/etc|system|library|applications)(\/|$)/u.test(lower);
}

function isTempPath(raw: string): boolean {
  const lower = raw.trim().toLowerCase().replace(/\\/g, "/");
  return (
    /^%(temp|tmp)%(\/|$)/u.test(lower) || /^\/(tmp|var\/tmp|private\/tmp|dev\/shm)(\/|$)/u.test(lower) ||
    /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(\/|$)/u.test(lower)
  );
}

function isDevicePath(raw: string): boolean {
  const lower = raw.trim().toLowerCase().replace(/\\/g, "/");
  return /^\/(dev\/null|dev\/stdout|dev\/stderr|dev\/stdin)$/u.test(lower) || lower === "nul";
}
const SENSITIVE_BASENAMES = new Set([
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".npmrc", ".netrc", "_netrc",
  ".git-credentials", ".pgpass", ".my.cnf",
]);

function isSensitivePath(raw: string): boolean {
  const lower = raw.trim().replace(/^@/, "").toLowerCase().replace(/\\/g, "/");
  const base = lower.split("/").filter((part) => part.length > 0).pop() ?? "";
  if (SENSITIVE_BASENAMES.has(base) || /\.(p12|pfx)$/u.test(base)) return true;
  if (lower.includes("/.ssh/") || lower.includes("/.aws/credentials") || lower.includes("/.kube/config")) return true;
  if (lower.includes("/.docker/config.json") || lower.includes("/.gnupg/")) return true;
  return /^\/(etc|private\/etc)\/(shadow|gshadow|sudoers)(\/|$)/u.test(lower) || lower.includes("/etc/sudoers.d/");
}

function isCredentialishToken(raw: string): boolean {
  // 支持 `-F file=@.env` / `-d @credentials`：先剥掉 `key=`，再去掉 curl 的 `@` 前缀。
  const lower = raw.trim().replace(/^[^=\s]*=/u, "").replace(/^@/, "").toLowerCase().replace(/\\/g, "/");
  const base = lower.split("/").filter((part) => part.length > 0).pop() ?? "";
  return isSensitivePath(lower) || base === ".env" || base.startsWith(".env.");
}

// ============================================================
// 命令切分
// ============================================================

const WRAPPER_NAMES = new Set([
  "sudo", "doas", "pkexec", "env", "command", "builtin", "nohup", "nice", "time", "stdbuf", "xargs",
  "sshpass", "runas",
]);

/** 各包装器里“下一个 token 是参数值”的短开关，避免把参数值当成真正的命令。 */
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["u", "g", "p", "C", "h", "r", "t", "U", "D", "R", "T"]),
  doas: new Set(["u", "C"]), pkexec: new Set(["u"]), env: new Set(["u", "C", "S"]),
  nice: new Set(["n"]), time: new Set(["f", "o"]), stdbuf: new Set(["i", "o", "e"]),
  xargs: new Set(["n", "P", "I", "d", "L", "s", "E", "a"]), sshpass: new Set(["p", "e", "f", "d"]),
  runas: new Set<string>(),
};

function analyzeCommand(command: string, cwd: ResolvedPath | undefined): CommandFacts {
  return { raw: command, segments: splitCommandSegments(command).map(splitWords), cwd };
}

/** 嵌套 shell 的递进展开上限：root 深度 0，最多再展开 3 层 payload。 */
const MAX_NESTED_SHELL_DEPTH = 3;
/** 防御性事实上限：每层都塞满嵌套时也不让纯函数展开出无界事实。 */
const MAX_COMMAND_FACTS = 32;
const POSIX_SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const CMD_SHELL_NAMES = new Set(["cmd", "cmd.exe"]);
const POWERSHELL_NAMES = new Set(["powershell", "powershell.exe", "pwsh", "pwsh.exe"]);

/**
 * 展开 `bash -c` / `cmd /c` / `powershell -Command` 里的 payload，再让同一组 20 条规则分析。
 *
 * 不展开会让 `bash -c "rm -rf /"` 只被当成外层 bash：命令规则全部按内层文本匹配，必须递归。
 * 递归有界（深度 ≤3 + 事实总量上限），payload 只是原文的子串，不会自造无限循环。
 */
function expandCommandFacts(root: CommandFacts): CommandFacts[] {
  const expanded: CommandFacts[] = [];
  const visit = (facts: CommandFacts, depth: number): void => {
    if (expanded.length >= MAX_COMMAND_FACTS) return;
    expanded.push(facts);
    if (depth >= MAX_NESTED_SHELL_DEPTH) return;
    // payload 继承外层执行到该段时的 cwd：`cd /etc && bash -c "echo x > passwd"` 的写目标是 /etc/passwd。
    for (const nested of nestedShellPayloads(facts)) visit(analyzeCommand(nested.payload, nested.cwd), depth + 1);
  };
  visit(root, 0);
  return expanded;
}

interface NestedPayload {
  payload: string;
  cwd: ResolvedPath | undefined;
}

function nestedShellPayloads(facts: CommandFacts): NestedPayload[] {
  const payloads: NestedPayload[] = [];
  for (const { words, cwd } of segmentsWithCwd(facts)) {
    // parseCommand 已经剥掉 sudo/env/command 等包装器：`sudo bash -c '…'` 会先看到 bash。
    const parsed = parseCommand(words);
    if (!parsed) continue;
    const payload =
      POSIX_SHELL_NAMES.has(parsed.name)
        ? payloadAfterShortFlag(parsed.args, "c")
        : CMD_SHELL_NAMES.has(parsed.name)
          ? payloadAfterFlag(parsed.args, (arg) => arg === "/c" || arg === "/k")
          : POWERSHELL_NAMES.has(parsed.name)
            ? payloadAfterFlag(parsed.args, isPowerShellCommandFlag)
            : undefined;
    if (payload !== undefined) payloads.push({ payload, cwd });
  }
  return payloads;
}

/** `bash -c cmd` / `bash -lc cmd`：-c 可以是短开关簇里的一员。 */
function payloadAfterShortFlag(args: string[], flag: string): string | undefined {
  const index = args.findIndex((arg) => /^-[A-Za-z]+$/u.test(arg) && arg.slice(1).includes(flag));
  return index === -1 ? undefined : args[index + 1];
}

/** cmd / powershell 的未加引号 payload 会被拆成多个词，按原顺序拼回去。 */
function payloadAfterFlag(args: string[], matches: (arg: string) => boolean): string | undefined {
  const index = args.findIndex(matches);
  if (index === -1) return undefined;
  const payload = args.slice(index + 1).join(" ").trim();
  return payload.length === 0 ? undefined : payload;
}

function isPowerShellCommandFlag(arg: string): boolean {
  const lower = arg.toLowerCase();
  return lower === "-command" || lower === "-c" || lower === "--command";
}

/** 按引号/转义状态扫描，遇到 boundary 字符切块；两块函数共用同一套引号规则。 */
function scanChunks(source: string, boundary: (char: string) => boolean): string[] {
  const chunks: string[] = [];
  let current = "";
  let quote: "'" | '"' | "`" | undefined;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (quote !== undefined) {
      current += char;
      if (char === "\\" && quote === '"' && i + 1 < source.length) current += source[++i]!;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") quote = char;
    else if (char === "\\" && i + 1 < source.length) {
      current += char + source[++i]!;
      continue;
    } else if (boundary(char)) {
      chunks.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  chunks.push(current);
  return chunks;
}

function splitCommandSegments(command: string): string[] {
  // `&&`/`||` 的第二个字符会切成一个空块，过滤掉即可。
  return scanChunks(command, (char) => char === "\n" || char === ";" || char === "&" || char === "|").filter(
    (segment) => segment.trim().length > 0,
  );
}

function splitWords(segment: string): string[] {
  const words: string[] = [];
  for (const raw of scanChunks(segment, (char) => /\s/u.test(char))) {
    if (raw.length === 0) continue;
    const unquoted = unquote(raw);
    // `>/etc/passwd`、`2>>log` 这类紧贴的重定向拆成操作符 + 目标，路径规则才看得到目标。
    // 第三段排除 `>`：否则裸 `>>` 会被回溯拆成两个 `>`，目标被吞掉。
    const redirect = /^(\d*)(>>?)([^>]+)$/u.exec(unquoted);
    if (!redirect || redirect[3] === undefined) {
      words.push(unquoted);
      continue;
    }
    if (redirect[1]) words.push(redirect[1]);
    words.push(redirect[2]!, unquote(redirect[3]));
  }
  // `(cd /etc && …)`、`{ cd …; }`、`! cd …` 这类分组前缀会粘在第一个词上，剥掉才能识别 cd/写命令。
  while (words.length > 0 && /^[({!]+$/u.test(words[0]!)) words.shift();
  if (words.length > 0) words[0] = words[0]!.replace(/^[({!]+/u, "");
  return words;
}

function unquote(value: string): string {
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'" || value[0] === "`")) {
    const end = value.lastIndexOf(value[0]!);
    if (end > 0) {
      const inner = value.slice(1, end);
      // 双引号里 `\"`、`\\` 是转义：嵌套 shell 的 payload 常靠它分层，不还原就取不到内层命令。
      return value[0] === '"' ? unescapeDoubleQuoted(inner) : inner;
    }
  }
  return value;
}

function unescapeDoubleQuoted(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    const next = value[index + 1];
    if (char === "\\" && next !== undefined && (next === '"' || next === "\\" || next === "$" || next === "`")) {
      out += next;
      index++;
      continue;
    }
    out += char;
  }
  return out;
}

function basename(token: string): string {
  const parts = token.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] ?? token;
}

function isShortOrLongFlag(word: string): boolean {
  return word.startsWith("-") && word !== "-";
}

/** 返回去掉 sudo/env/command… 包装器后的真实命令索引。 */
function commandIndex(words: string[]): number {
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (word.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word)) {
      index++;
      continue;
    }
    const name = basename(word).toLowerCase();
    if (!WRAPPER_NAMES.has(name)) return index;
    index = skipWrapper(words, index, WRAPPER_VALUE_FLAGS[name] ?? new Set<string>());
  }
  return -1;
}

function skipWrapper(words: string[], index: number, valueFlags: ReadonlySet<string>): number {
  let cursor = index + 1;
  while (cursor < words.length) {
    const word = words[cursor]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word) || word.startsWith("--")) cursor++;
    else if (word.startsWith("-") && word.length > 1) {
      cursor += !word.includes("=") && valueFlags.has(word.slice(1)) ? 2 : 1;
    } else return cursor;
  }
  return cursor;
}

interface ParsedCommand {
  name: string;
  args: string[];
}

function parseCommand(words: string[]): ParsedCommand | undefined {
  const index = commandIndex(words);
  return index === -1 ? undefined : { name: basename(words[index]!).toLowerCase(), args: words.slice(index + 1) };
}

interface SegmentWithCwd {
  words: string[];
  /** 执行这一段时的 cwd（`cd` 只影响后续段）。 */
  cwd: ResolvedPath | undefined;
}

/**
 * 静态跟踪 `cd` / `pushd` / `chdir` / PowerShell `Set-Location`：后续段的相对写目标与敏感读目标
 * 按更新后的 cwd 解析。只做静态解析，不猜命令替换/未知变量；解析不出的目标保持上一 cwd。
 */
function segmentsWithCwd(facts: CommandFacts): SegmentWithCwd[] {
  const segments: SegmentWithCwd[] = [];
  let cwd = facts.cwd;
  for (const words of facts.segments) {
    segments.push({ words, cwd });
    cwd = nextCwd(words, cwd);
  }
  return segments;
}

const CD_COMMANDS = new Set(["cd", "pushd", "chdir", "set-location"]);

function nextCwd(words: string[], cwd: ResolvedPath | undefined): ResolvedPath | undefined {
  const parsed = parseCommand(words);
  if (!parsed || !CD_COMMANDS.has(parsed.name)) return cwd;
  // `set-location -Path X` 的取值就是非 flag 的位置参数；`cd -- X` 同样跳过 flag。
  const target = parsed.args.find((arg) => !isShortOrLongFlag(arg));
  // `cd`/`pushd` 无参数、`cd -`、`popd` 都依赖运行期历史目录，静态无法得知，保持上一 cwd。
  return target === undefined || target === "-" ? cwd : resolveCdTarget(target, cwd) ?? cwd;
}

function resolveCdTarget(raw: string, cwd: ResolvedPath | undefined): ResolvedPath | undefined {
  const value = raw.trim().replace(/^['"]|['"]$/g, "");
  if (value.length === 0) return undefined;
  // 只有 HOME 类变量是静态已知；其余 `$VAR`、`$(…)`、反引号都是不可知，保守保持上一 cwd。
  const expanded = value
    .replace(/^\$\{HOME\}(?=\/|$)/u, "~")
    .replace(/^\$HOME(?=\/|$)/u, "~")
    .replace(/^%USERPROFILE%(?=\\|\/|$)/iu, "~")
    .replace(/^\$env:USERPROFILE(?=\\|\/|$)/iu, "~");
  if (expanded.includes("$") || expanded.includes("`")) return undefined;
  return resolvePath(expanded, cwd);
}

function shortFlagString(args: string[]): string {
  return args.filter((arg) => /^-[A-Za-z]+$/u.test(arg)).map((arg) => arg.slice(1)).join("");
}

function hasShortFlag(args: string[], flag: string): boolean {
  if (args.includes(`--${flag === "f" ? "force" : flag}`)) return true;
  return shortFlagString(args).includes(flag);
}

// ============================================================
// 各规则实现
// ============================================================

function hasRecursiveForceDelete(facts: CommandFacts): boolean {
  for (const { words, cwd } of segmentsWithCwd(facts)) {
    const parsed = parseCommand(words);
    if (!parsed || parsed.name !== "rm") continue;
    const shortFlags = shortFlagString(parsed.args);
    const recursive = shortFlags.includes("r") || shortFlags.includes("R") || parsed.args.includes("--recursive");
    if (!recursive) continue;
    if (shortFlags.includes("f") || parsed.args.includes("--force")) return true;
    const targets = parsed.args.filter((arg) => !isShortOrLongFlag(arg));
    if (targets.some((target) => isDestructiveRootTarget(target, cwd))) return true;
  }
  return false;
}

function isDestructiveRootTarget(target: string, cwd: ResolvedPath | undefined): boolean {
  const trimmed = target.trim();
  // 通配目标要去掉 `*` 之前判断：`rm -r *` 的 cleaned 会变成空串，否则会被误判为安全。
  if (trimmed === "*" || trimmed === "**" || trimmed === "/*" || trimmed === "./*") return true;
  const cleaned = trimmed.replace(/\/?\*+$/u, "") || "/";
  const lower = cleaned.toLowerCase();
  if (cleaned === "/" || cleaned === "." || cleaned === ".." || cleaned === "./" || cleaned === "~" ||
      cleaned === "~/" || lower === "$home" || lower === "${home}" || lower === "%userprofile%") return true;
  const resolved = resolvePath(cleaned, cwd);
  if (/^[a-z]:$/u.test(resolved.text.toLowerCase())) return true;
  return cwd !== undefined && isWithinRoot(cwd, resolved) && isWithinRoot(resolved, cwd);
}

const BULK_DELETE_PATTERN =
  /(?:\bfind\b[^\n|;]*\s-delete\b)|(?:\bfind\b[^\n|;]*\s-exec\b[^\n|;]*\brm\b)|(?:\bxargs\b[^\n|;]*\b(?:rm|rmdir)\b)|(?:\b(?:remove-item|del|erase)\b[^\n|;]*\/s\b)|(?:\b(?:remove-item)\b[^\n|;]*-recurse\b)|(?:\b(?:rd|rmdir)\b[^\n|;]*\/s\b)/iu;

function hasDiskOverwrite(facts: CommandFacts): boolean {
  if (/(?:^|[^0-9])>>?\s*\/dev\/(?:sd|nvme|disk|hd)[a-z0-9]*/iu.test(facts.raw)) return true;
  for (const segment of facts.segments) {
    const parsed = parseCommand(segment);
    if (!parsed) continue;
    if (parsed.name === "dd" && parsed.args.some((arg) => /^of=/iu.test(arg) && /(?:^of=[/\\]+dev[/\\]|physicaldrive)/iu.test(arg))) return true;
    if (parsed.name.startsWith("mkfs") || parsed.name === "diskpart") return true;
    if (parsed.name === "format" && parsed.args.some((arg) => /^[a-z]:$/iu.test(arg))) return true;
    if (parsed.name === "truncate" &&
        parsed.args.some((arg, index) => arg === "-s" && /^0[kmg]?$/iu.test(parsed.args[index + 1] ?? ""))) return true;
  }
  return false;
}

function collectWritePaths(toolName: string, record: Record<string, unknown> | undefined): string[] {
  if (!record) return [];
  if (toolName === "write" || toolName === "edit") {
    const filePath = readStringField(record, "file_path");
    return filePath === undefined ? [] : [filePath];
  }
  if (toolName !== "applypatch") return [];
  const patchText = readStringField(record, "patch_text");
  return patchText === undefined ? [] : extractPatchPaths(patchText);
}

function extractPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  const pattern = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gmu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(patchText)) !== null) {
    const path = (match[1] ?? match[2])?.trim();
    if (path) paths.push(path);
  }
  return paths;
}
function collectReadPaths(toolName: string, record: Record<string, unknown> | undefined): string[] {
  const filePath = toolName === "read" ? readStringField(record, "file_path") : undefined;
  return filePath === undefined ? [] : [filePath];
}

interface MutationTarget {
  raw: string;
  resolved: ParsedPath;
}

const MUTATION_VERBS = new Set([
  "rm", "mv", "cp", "tee", "chmod", "chown", "chgrp", "setfacl", "chattr", "icacls", "takeown",
  "truncate", "dd", "ln", "mkdir", "touch", "install", "shred",
]);

/** `sed -i` / `perl -pi` / `ruby -i` 原地编辑：不走 Write/Edit，只有带 -i 时才是写目标。 */
const IN_PLACE_EDITORS = new Set(["sed", "perl", "ruby"]);

function hasInPlaceEditFlag(name: string, args: string[]): boolean {
  return args.some((arg) => {
    if (arg === "--in-place" || arg.startsWith("--in-place=")) return true;
    if (!arg.startsWith("-") || arg.startsWith("--")) return false;
    const cluster = arg.slice(1).split(".")[0] ?? "";
    // perl/ruby 的大写开关会带模块名（perl -Mstrict、ruby -Ilib），只在纯小写簇里认 i；
    // sed 允许 -Ei 这类组合，按原文判断。
    return cluster.includes("i") && (name === "sed" || /^[a-z]+$/u.test(cluster));
  });
}

function isBashWriteVerb(name: string, args: string[]): boolean {
  return MUTATION_VERBS.has(name) || (IN_PLACE_EDITORS.has(name) && hasInPlaceEditFlag(name, args));
}

/** Bash 的写目标：变更动词的位置参数 + 重定向/tee 目标；每段按当时的 cwd 解析。 */
function bashMutationTargets(facts: CommandFacts): MutationTarget[] {
  const targets: MutationTarget[] = [];
  for (const { words, cwd } of segmentsWithCwd(facts)) {
    const push = (raw: string): void => {
      if (raw.length > 0) targets.push({ raw, resolved: resolvePath(raw, cwd) as ParsedPath });
    };
    const parsed = parseCommand(words);
    if (parsed && isBashWriteVerb(parsed.name, parsed.args)) {
      for (const arg of parsed.args) {
        if (!isShortOrLongFlag(arg) && arg !== ">" && arg !== ">>") push(arg);
      }
    }
    for (const target of redirectionTargets(words)) push(target);
  }
  return targets;
}

/** 重定向目标：`>`/`>>` 后的词，以及 `tee` 的位置参数。 */
function redirectionTargets(words: string[]): string[] {
  const targets: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word === ">" || word === ">>" || word === ">|") {
      const next = words[index + 1];
      if (next !== undefined) targets.push(next);
      index++;
    } else if (basename(word).toLowerCase() === "tee") {
      targets.push(...words.slice(index + 1).filter((candidate) => !candidate.startsWith("-")));
      break;
    }
  }
  return targets;
}

function hasOutsideWorkspaceWrite(
  writePaths: string[],
  facts: CommandFacts | undefined,
  workspace: ResolvedPath,
  allowedWriteRoots: readonly ResolvedPath[],
): boolean {
  const outside = (raw: string, resolvedPath?: ResolvedPath): boolean => {
    const resolved = resolvedPath ?? resolvePath(raw, workspace);
    // `cd /tmp && echo x > f`：目标本身是相对名，必须按解析后的 cwd 判断临时目录豁免。
    if (isTempPath(raw) || isDevicePath(raw) || isTempPath(resolved.text) || isDevicePath(resolved.text)) return false;
    if (!resolved.absolute) return false;
    // 受信写根（项目 Memory）：内部记忆读写不是模型越界写，不要求 justification。
    if (allowedWriteRoots.some((root) => isWithinRoot(resolved, root))) return false;
    // 系统目录即使落在工作区外也由 system-directory-write 负责；这里只补齐其余越界写入。
    return isSystemPath(resolved.text) || !isWithinRoot(resolved, workspace);
  };
  if (writePaths.some((path) => outside(path))) return true;
  // 只检查“确实会写”的路径（变更动词 + 重定向），不碰只读参数里的路径。
  return facts !== undefined && bashMutationTargets(facts).some((target) => outside(target.raw, target.resolved));
}

const READ_VERBS = new Set([
  "cat", "head", "tail", "less", "more", "most", "grep", "egrep", "fgrep", "rg", "strings", "xxd",
  "od", "hexdump", "base64", "cp", "tar", "zip", "mv", "ln",
]);

function hasSensitiveRead(facts: CommandFacts): boolean {
  for (const { words, cwd } of segmentsWithCwd(facts)) {
    const parsed = parseCommand(words);
    if (!parsed || !READ_VERBS.has(parsed.name)) continue;
    // `cd /etc && cat shadow`：参数本身只是相对名，必须按 cwd 解析后再判敏感路径；
    // 内联脚本里的路径（`grep key …`）整段再扫一次。
    const candidates = parsed.args.filter((arg) => !isShortOrLongFlag(arg));
    if (candidates.some((arg) => isSensitivePath(arg) || isSensitivePath(resolvePath(arg, cwd).text))) return true;
    if (words.some((word) => isSensitivePath(word))) return true;
  }
  return false;
}

const NETWORK_EXFIL_VERBS = new Set(["curl", "wget", "nc", "ncat", "netcat", "telnet", "ftp", "sftp"]);

function hasSecretExfiltration(facts: CommandFacts): boolean {
  const network = facts.segments.some((segment) => NETWORK_EXFIL_VERBS.has(parseCommand(segment)?.name ?? ""));
  return network && facts.segments.some((segment) => segment.some((word) => isCredentialishToken(word)));
}

interface ParsedGit {
  subcommand: string;
  args: string[];
}

function parseGit(words: string[]): ParsedGit | undefined {
  const index = commandIndex(words);
  if (index === -1 || basename(words[index]!).toLowerCase() !== "git") return undefined;
  let cursor = index + 1;
  while (cursor < words.length) {
    const word = words[cursor]!;
    if (word.startsWith("--")) {
      const long = word.slice(2).split("=")[0] ?? "";
      const takesValue = ["git-dir", "work-tree", "namespace", "exec-path", "super-prefix"].includes(long);
      cursor += takesValue && !word.includes("=") ? 2 : 1;
      continue;
    }
    if (word.startsWith("-")) {
      // -C <path> / -c <key=value> 带参数；其余是布尔开关。
      cursor += word.length === 2 && (word === "-C" || word === "-c") ? 2 : 1;
      continue;
    }
    return { subcommand: word.toLowerCase(), args: words.slice(cursor + 1) };
  }
  return undefined;
}

function hasForcePushFlag(args: string[]): boolean {
  const forceFlags = ["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror"];
  if (args.some((arg) => forceFlags.includes(arg))) return true;
  const short = shortFlagString(args);
  if (short.includes("f") || short.includes("d")) return true;
  // `+main` / `:branch` refspec：强制更新与远端分支删除，同属不可逆类别。
  return args.some((arg) => !isShortOrLongFlag(arg) && (arg.startsWith("+") || arg.startsWith(":")));
}

function isGitDiscardUncommitted(git: ParsedGit): boolean {
  const targets = git.args.filter((arg) => !isShortOrLongFlag(arg));
  const discardsAll = targets.includes(".") || targets.includes(":/") || targets.includes("*");
  if (git.subcommand === "checkout" || git.subcommand === "restore") return discardsAll;
  return git.subcommand === "stash" && (git.args[0] === "drop" || git.args[0] === "clear");
}

function hasPrivilegeEscalation(facts: CommandFacts): boolean {
  for (const segment of facts.segments) {
    const word = segment.find(
      (token) => !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token) && !["command", "builtin", "env"].includes(basename(token).toLowerCase()),
    );
    if (word === undefined) continue;
    const name = basename(word).toLowerCase();
    if (["sudo", "doas", "pkexec", "runas"].includes(name)) return true;
    if (name === "su" && segment.some((arg) => arg === "-c" || arg === "--command")) return true;
  }
  return false;
}

const PERMISSION_VERBS = new Set(["chmod", "chown", "chgrp", "setfacl", "chattr", "icacls", "takeown"]);

function assessPermissionChange(facts: CommandFacts, workspace: ResolvedPath | undefined): ToolRiskLevel | undefined {
  let level: ToolRiskLevel | undefined;
  for (const { words, cwd } of segmentsWithCwd(facts)) {
    const parsed = parseCommand(words);
    if (!parsed || !PERMISSION_VERBS.has(parsed.name)) continue;
    const recursive =
      parsed.args.includes("--recursive") ||
      parsed.args.some((arg) => /^-[A-Za-z]*R[A-Za-z]*$/u.test(arg) || /^\/T$/iu.test(arg) || arg === "-Recurse");
    const sensitiveTarget = parsed.args.some((target) => {
      if (isShortOrLongFlag(target)) return false;
      const resolved = resolvePath(target, cwd);
      return isSystemPath(resolved.text) || (workspace !== undefined && isWithinRoot(workspace, resolved) && isWithinRoot(resolved, workspace));
    });
    if (recursive || sensitiveTarget) return "high";
    level = "medium";
  }
  return level;
}

const REMOTE_EXEC_VERBS = new Set(["ssh", "mosh", "ansible", "psexec", "winrs", "sshpass"]);
const CONTAINER_VERBS = new Set(["docker", "podman", "kubectl", "oc", "nerdctl"]);

function hasRemoteCommandExecution(facts: CommandFacts): boolean {
  for (const segment of facts.segments) {
    const parsed = parseCommand(segment);
    if (!parsed) continue;
    if (REMOTE_EXEC_VERBS.has(parsed.name)) return true;
    if (CONTAINER_VERBS.has(parsed.name) && parsed.args.find((arg) => !isShortOrLongFlag(arg)) === "exec") return true;
  }
  return false;
}

/** 包管理器里“下一个 token 是取值”的长开关；用于跳过 `npm --registry https://x publish` 的 registry 值。 */
const PACKAGE_VALUE_FLAGS = new Set([
  "--registry", "--tag", "--access", "--otp", "--workspace", "--filter", "--prefix", "--userconfig",
  "--cache", "--loglevel", "--scope", "--auth-type", "--publish-branch", "--before", "--since", "--depth",
  "--network-timeout", "--fetch-timeout", "--target", "--package", "--features", "--manifest-path",
  "--token", "--username", "--email", "--repository", "--config", "--platform", "--arch",
]);

function packageSubcommands(args: string[]): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "-w" || (arg.startsWith("--") && !arg.includes("=") && PACKAGE_VALUE_FLAGS.has(arg))) index++;
    else if (!arg.startsWith("-")) positionals.push(arg);
  }
  return positionals;
}

const PUBLISH_SUBCOMMANDS = new Map([
  ["npm", "publish"], ["pnpm", "publish"], ["yarn", "publish"], ["bun", "publish"], ["cargo", "publish"],
  ["gem", "push"], ["twine", "upload"], ["poetry", "publish"], ["docker", "push"],
]);

function hasPackagePublish(facts: CommandFacts): boolean {
  for (const segment of facts.segments) {
    const parsed = parseCommand(segment);
    if (!parsed) continue;
    const args = packageSubcommands(parsed.args);
    const publish = PUBLISH_SUBCOMMANDS.get(parsed.name);
    if (publish !== undefined && publish === args[0]) return true;
    if (parsed.name === "dotnet" && args[0] === "nuget" && args[1] === "push") return true;
    if (parsed.name === "gh" && args[0] === "release" && args[1] === "create") return true;
  }
  return false;
}

const DATABASE_CLIENT_PATTERN =
  /\b(?:psql|mysql|mariadb|mysqladmin|sqlite3|sqlcmd|mongosh|mongo|clickhouse-client|duckdb|trino|presto)\b/iu;
const DATABASE_DROP_PATTERN = /\bdrop\s+(?:database|schema|table|index|view)\b/iu;
const DATABASE_TRUNCATE_PATTERN = /\btruncate\s+(?:table\s+)?["`\w.]/iu;
const DATABASE_FLUSH_PATTERN = /\b(?:flushall|flushdb)\b/iu;
const DATABASE_DROP_METHOD_PATTERN = /\bdropdatabase\s*\(/iu;

function hasDatabaseDestructive(text: string, requireSqlClient: boolean): boolean {
  // Bash 里的 SQL 往往只是提交信息/文档字符串；没有数据库客户端时不按破坏性 SQL 处理，控制误报。
  if (requireSqlClient && !DATABASE_CLIENT_PATTERN.test(text)) return false;
  if (DATABASE_DROP_PATTERN.test(text) || DATABASE_TRUNCATE_PATTERN.test(text)) return true;
  if (DATABASE_FLUSH_PATTERN.test(text) || DATABASE_DROP_METHOD_PATTERN.test(text)) return true;
  // `DELETE FROM t` 只有在整条语句没有 WHERE 时才算破坏性；带 WHERE 的定向删除不拦。
  const deletePattern = /\bdelete\s+from\b/giu;
  let match: RegExpExecArray | null;
  while ((match = deletePattern.exec(text)) !== null) {
    if (!/\bwhere\b/iu.test(text.slice(match.index).split(";")[0] ?? "")) return true;
  }
  return false;
}

const REMOTE_SCRIPT_PIPE_PATTERNS: readonly RegExp[] = [
  /\b(?:curl|wget)\b[^|\n;]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|fish|python[\d.]*|perl|node|ruby)\b/iu,
  /\b(?:bash|sh|zsh)\s+<\(\s*(?:curl|wget)\b/iu,
  /\b(?:bash|sh|zsh)\s+-c\s+["']?\$\(\s*(?:curl|wget)\b/iu,
  /\b(?:iwr|invoke-webrequest)\b[^|\n;]*\|\s*(?:iex|invoke-expression)\b/iu,
];

function hasDownloadAndExecute(facts: CommandFacts): boolean {
  const raw = facts.raw;
  if (/\b(?:invoke-webrequest|iwr)\b[^\n;]*-outfile\b/iu.test(raw) && /\bstart-process\b/iu.test(raw)) return true;
  if (!/\b(?:curl|wget)\b/iu.test(raw)) return false;
  if (!/(?:^|\s)(?:-o|-O|--output|--output-document|--out)(?:\s|=|$)/u.test(raw)) return false;
  const chmods = /\bchmod\s+(?:[ugoa]*\+x|[0-7]{3,4})\b/iu.test(raw);
  return chmods || facts.segments.some((segment) => segment[0]?.startsWith("./") === true);
}

const ENCODED_PAYLOAD_PATTERNS: readonly RegExp[] = [
  /\bbase64\s+(?:-d|--decode|-D)\b[^|\n;]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python[\d.]*|perl|node|ruby)\b/iu,
  /\bxxd\s+-r\b[^|\n;]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python[\d.]*|perl|node|ruby)\b/iu,
  /\beval\s+\$\(\s*base64\s+(?:-d|--decode)\b/iu,
  /\b-encodedcommand\b/iu,
  /\bfrombase64string\b[\s\S]{0,300}\b(?:iex|invoke-expression)\b/iu,
  /\b(?:iex|invoke-expression)\b[\s\S]{0,300}\bfrombase64string\b/iu,
  /\beval\s*\(\s*atob\s*\(/iu,
];

const SHELL_INIT_BASENAMES = new Set([
  ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zshenv",
  ".zprofile", ".zlogin", ".zlogout", "authorized_keys", ".netrc", "config.fish",
]);

function isShellConfigOrPrivilegePath(raw: string): boolean {
  const lower = raw.trim().replace(/^['"]|['"]$/g, "").toLowerCase().replace(/\\/g, "/");
  const base = lower.split("/").filter((part) => part.length > 0).pop() ?? "";
  if (SHELL_INIT_BASENAMES.has(base)) return true;
  if (lower.endsWith("/.ssh/authorized_keys") || lower.endsWith("~/.ssh/authorized_keys")) return true;
  return /^\/(etc|private\/etc)\/(passwd|shadow|gshadow|sudoers|sudoers\.d\/|hosts|crontab|cron\.|profile|profile\.d\/|ssh\/sshd_config|systemd\/|rc\.local|init\.d\/)/u.test(lower);
}

function hasDangerousRedirection(facts: CommandFacts): boolean {
  for (const { words, cwd } of segmentsWithCwd(facts)) {
    if (
      redirectionTargets(words).some(
        (target) => isShellConfigOrPrivilegePath(target) || isShellConfigOrPrivilegePath(resolvePath(target, cwd).text),
      )
    ) return true;
    const parsed = parseCommand(words);
    if (parsed?.name === "crontab" &&
        (parsed.args.includes("-r") || parsed.args.some((arg) => !isShortOrLongFlag(arg)))) return true;
  }
  return false;
}
