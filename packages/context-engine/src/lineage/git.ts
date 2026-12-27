import { execFile } from "node:child_process";

/**
 * Git 读取边界：
 * - 只调用 `git` CLI，命令参数显式数组化，绝不拼 shell 字符串；
 * - 每次调用有超时与输出上限；
 * - 失败返回 null，由上层决定是否跳过，不影响其它索引。
 */
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
// 探测结果最长是 64 位 SHA 加换行，只给同样受 maxBuffer 限制的 stderr 留少量告警空间。
const GIT_PROBE_MAX_BYTES = 4 * 1024;
// 即使调用方传入异常 limit，也不能让 git log 产出无界历史文本。
const MAX_LOG_COMMITS = 200;
const MAX_PATCH_CHARS = 160_000;

export interface GitCommitMetadata {
  sha: string;
  shortSha: string;
  author: string;
  /** Unix 毫秒。 */
  authoredAt: number;
  subject: string;
  body: string;
}

export interface GitChangedFile {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
}

export interface GitCommitDetails {
  files: GitChangedFile[];
  /** 有界 unified diff 文本（最多 160k 字符）。 */
  patch: string;
  /** patch 是否被截断；截断时不能据此判定“纯格式化提交”。 */
  patchTruncated: boolean;
}

interface GitRunOptions {
  signal?: AbortSignal;
  /** 只有输出超限才值得退回 numstat；超时或执行失败不能再启动一轮相同的读取。 */
  onOverflow?: () => void;
  maxBuffer?: number;
}

// 只剥离仓库/路径选择和命令级覆盖，不动宿主的全局配置文件、Git 安装路径等设置。
const LOCAL_GIT_ENV = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG", "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS", "GIT_DIR", "GIT_GRAFT_FILE", "GIT_IMPLICIT_WORK_TREE", "GIT_INDEX_FILE",
  "GIT_INTERNAL_SUPER_PREFIX", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE", "GIT_SHALLOW_FILE", "GIT_WORK_TREE", "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_LITERAL_PATHSPECS", "GIT_OPTIONAL_LOCKS",
  "GIT_PAGER", "GIT_TERMINAL_PROMPT", "GIT_NO_LAZY_FETCH",
]);

function gitEnvironment(): NodeJS.ProcessEnv {
  // hook / 宿主继承的 GIT_DIR、GIT_WORK_TREE 等会覆盖 -C，导致另一个工作树的历史写入本库。
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LOCAL_GIT_ENV.has(key.toUpperCase()) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/iu.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    // 单文件回退使用仓库里的原始文件名，不能让冒号、通配符把范围扩大到工作区外。
    GIT_LITERAL_PATHSPECS: "1",
  };
}

function runGit(
  workspacePath: string,
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<string | null> {
  const { signal, maxBuffer = GIT_MAX_BUFFER } = options;
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["-C", workspacePath, "-c", "core.quotepath=false", ...args],
      {
        // 按原始字节限额，成功后才解码；多字节字符或无效 UTF-8 不能改变超限判据。
        encoding: "buffer",
        timeout: GIT_TIMEOUT_MS,
        // execFile 的超时和超限默认只发 SIGTERM；忽略该信号的进程会卡住释放。
        killSignal: "SIGKILL",
        maxBuffer,
        windowsHide: true,
        env: gitEnvironment(),
      },
      (error, stdout) => {
        signal?.removeEventListener("abort", stop);
        // stdout / stderr 超限共用同一个错误码。只有补丁本身撑满缓冲才退回 numstat，
        // 否则异常 stderr 会让索引器反复派生同一条注定失败的命令。
        if (!signal?.aborted && error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && stdout.length === maxBuffer) {
          options.onOverflow?.();
        }
        resolve(error || signal?.aborted ? null : stdout.toString("utf8"));
      },
    );
    // 内置 signal 会在子进程真正退出前回调 AbortError。这里只负责发出终止请求，
    // 仍由 execFile 在 close 后结算，避免暂停后立即继续时两代 Git 重叠。
    function stop(): void {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.kill("SIGKILL");
    }
    signal?.addEventListener("abort", stop, { once: true });
    // 初次检查和注册监听之间也可能发生 abort；补一次同步复核，不能让这一代 Git
    // 在暂停/替换后继续跑满 15 秒超时。
    if (signal?.aborted) stop();
    child.stdin?.end();
  });
}

export async function isGitRepository(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const output = await runGit(
    workspacePath,
    ["rev-parse", "--is-inside-work-tree"],
    { ...(signal ? { signal } : {}), maxBuffer: GIT_PROBE_MAX_BYTES },
  );
  return output?.trim() === "true";
}

// --revs-only 在新建或孤儿分支尚无提交时输出空串；命令失败则不能当作空历史清库。
export async function readLineageHead(workspacePath: string, signal: AbortSignal): Promise<string | null> {
  const output = await runGit(workspacePath, ["rev-parse", "--revs-only", "HEAD"], {
    signal, maxBuffer: GIT_PROBE_MAX_BYTES,
  });
  if (output === null) return null;
  const head = output.trim();
  return !head || isCommitId(head) ? head : null;
}

function isCommitId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
}

/**
 * 列出 HEAD 上最近的非 merge 提交（限定在 workspace 子树内）。
 * 返回 null 表示 git 不可用/目录不是仓库。
 */
export async function listRecentCommits(
  workspacePath: string,
  limit: number,
  signal?: AbortSignal,
  head = "HEAD",
): Promise<GitCommitMetadata[] | null> {
  if (head !== "HEAD" && !isCommitId(head)) return null;
  const requested = Math.floor(limit);
  const count = Number.isNaN(requested) ? 1 : Math.min(MAX_LOG_COMMITS, Math.max(1, requested));
  const output = await runGit(
    workspacePath,
    [
      "log",
      `-n${count}`,
      "--no-merges",
      "--no-decorate",
      "--no-show-signature",
      "--no-notes",
      // 提交正文允许普通控制字符，不能拿它们分隔记录；-z 同时给最后一列加 NUL。
      "-z",
      "--format=%H%x00%h%x00%an%x00%aI%x00%s%x00%b",
      head,
      "--",
      ".",
    ],
    signal ? { signal } : {},
  );
  if (output === null) return null;

  const commits: GitCommitMetadata[] = [];
  // 多保留一个越界字段来识别超量记录。即使恰好切在最后一列，也必须有 -z 的结束符，
  // 否则截断正文会被当作完整提交写回，之后按 SHA 复用就永远不会再读取。
  const fields = output.split("\0", count * 6 + 2);
  if (fields.pop() !== "" || fields.length % 6 !== 0) return null;
  for (let cursor = 0; cursor < fields.length; cursor += 6) {
    const [sha, shortSha, author, isoDate, subject, body] = fields.slice(cursor, cursor + 6);
    if (!sha || !isCommitId(sha) || !shortSha || !sha.startsWith(shortSha)) return null;
    const authoredAt = Date.parse(isoDate ?? "");
    if (!Number.isFinite(authoredAt)) return null;

    commits.push({
      sha,
      shortSha,
      author: cleanMessage(author ?? "", 120),
      authoredAt,
      subject: cleanMessage(subject ?? "", 500),
      body: cleanMessage(body ?? "", 4_000),
    });
  }
  return commits;
}

/**
 * 读取单条提交的 numstat 与 diff。
 * `--relative` 让路径相对 workspace（workspace 可能是仓库子目录），
 * `-- .` 把证据限定在 workspace 子树内。
 *
 * 超大提交（例如同步整个上游源码）的完整 patch 会超出 maxBuffer：
 * 此时退回只读 numstat + 单个最大文件的有限 patch，保证提交仍进入历史而不是被丢弃。
 */
export async function readCommitDetails(
  workspacePath: string,
  sha: string,
  signal?: AbortSignal,
): Promise<GitCommitDetails | null> {
  if (!isCommitId(sha) || signal?.aborted) return null;
  const baseArgs = [
    "show",
    "--no-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-show-signature",
    "--relative",
    "--format=",
  ];
  let overflow = false;
  const combined = await runGit(
    workspacePath,
    [...baseArgs, "--numstat", "--unified=2", sha, "--", "."],
    { ...(signal ? { signal } : {}), onOverflow: () => { overflow = true; } },
  );
  if (combined !== null) return parseShowOutput(combined);
  if (!overflow || signal?.aborted) return null;

  const numstat = await runGit(workspacePath, [...baseArgs, "--numstat", sha, "--", "."], {
    ...(signal ? { signal } : {}),
    maxBuffer: GIT_MAX_BUFFER,
  });
  if (numstat === null) {
    return null;
  }
  const files = parseNumstat(numstat);
  const keyFile = pickLargestFile(files);
  const patch = keyFile ? await readSingleFilePatch(workspacePath, sha, keyFile, signal) : "";
  return { files, patch, patchTruncated: true };
}

function parseShowOutput(output: string): GitCommitDetails {
  // patch 最多只需要前 160k 字符。先定位边界，再切片，避免把 8MB 的短行 diff 拆成海量字符串。
  const start = output.search(/^diff --git /mu);
  const files = parseNumstat(start < 0 ? output : output.slice(0, start));
  const patch = start < 0 ? "" : output.slice(start, start + MAX_PATCH_CHARS).replace(/\r\n/gu, "\n");
  return { files, patch, patchTruncated: start >= 0 && output.length - start > MAX_PATCH_CHARS };
}

function parseNumstat(output: string): GitChangedFile[] {
  const files: GitChangedFile[] = [];
  // numstat 回退也会吃满进程预算。逐行消费，避免对数百万个短行先构造一份 split 数组。
  let start = 0;
  while (start < output.length) {
    const newline = output.indexOf("\n", start);
    const end = newline < 0 ? output.length : newline;
    const file = parseNumstatLine(output.slice(start, output[end - 1] === "\r" ? end - 1 : end));
    if (file) files.push(file);
    start = end + 1;
  }
  return files;
}

function parseNumstatLine(line: string): GitChangedFile | null {
  if (!line.trim()) return null;
  const firstTab = line.indexOf("\t");
  const secondTab = firstTab < 0 ? -1 : line.indexOf("\t", firstTab + 1);
  if (firstTab < 0 || secondTab < 0) return null;
  const addedRaw = line.slice(0, firstTab);
  const removedRaw = line.slice(firstTab + 1, secondTab);
  const path = unquoteGitPath(line.slice(secondTab + 1));
  if (!path) return null;
  const binary = addedRaw === "-" || removedRaw === "-";
  return {
    path,
    added: binary ? 0 : Number.parseInt(addedRaw, 10) || 0,
    removed: binary ? 0 : Number.parseInt(removedRaw, 10) || 0,
    binary,
  };
}

function pickLargestFile(files: readonly GitChangedFile[]): string | null {
  let best: GitChangedFile | null = null;
  for (const file of files) {
    if (file.binary) continue;
    if (!best || file.added + file.removed > best.added + best.removed) {
      best = file;
    }
  }
  return best?.path ?? null;
}

async function readSingleFilePatch(
  workspacePath: string,
  sha: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const output = await runGit(
    workspacePath,
    [
      "show",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-show-signature",
      "--relative",
      "--format=",
      "--unified=2",
      sha,
      "--",
      filePath,
    ],
    {
      ...(signal ? { signal } : {}),
      maxBuffer: Math.min(GIT_MAX_BUFFER, 2 * 1024 * 1024),
    },
  );
  if (output === null) {
    return "";
  }
  return output.slice(0, MAX_PATCH_CHARS);
}

function cleanMessage(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n/gu, "\n").trim();
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars);
}

/** git 对含控制字符的路径会加引号；这里只处理常见转义，失败时保留原样。 */
function unquoteGitPath(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  if (!value.startsWith('"') || !value.endsWith('"')) {
    return value;
  }
  const inner = value.slice(1, -1);
  let result = "";
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (char !== "\\") {
      result += char;
      continue;
    }
    const next = inner[index + 1];
    if (next === undefined) break;
    index += 1;
    if (next === "t") result += "\t";
    else if (next === "n") result += "\n";
    else if (next === "r") result += "\r";
    else if (next === "\\" || next === '"') result += next;
    else if (/[0-7]/u.test(next)) {
      const octal = inner.slice(index, index + 3);
      if (/^[0-7]{3}$/u.test(octal)) {
        result += String.fromCharCode(Number.parseInt(octal, 8));
        index += 2;
      } else {
        result += next;
      }
    } else {
      result += next;
    }
  }
  return result;
}
