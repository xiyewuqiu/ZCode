import { execFile } from "node:child_process";

/**
 * Git 读取边界：
 * - 只调用 `git` CLI，命令参数显式数组化，绝不拼 shell 字符串；
 * - 每次调用有超时与输出上限；
 * - 失败返回 null，由上层决定是否跳过，不影响其它索引。
 */
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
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
  timeoutMs?: number;
  maxBuffer?: number;
}

function runGit(
  workspacePath: string,
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", workspacePath, "-c", "core.quotepath=false", ...args],
      {
        encoding: "utf8",
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
        windowsHide: true,
        // 绝不触发交互式凭据/分页；所有命令只读本地对象库。
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_PAGER: "cat",
          GIT_TERMINAL_PROMPT: "0",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : "");
      },
    );
  });
}

export async function isGitRepository(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const output = await runGit(
    workspacePath,
    ["rev-parse", "--is-inside-work-tree"],
    signal ? { signal } : {},
  );
  return output?.trim() === "true";
}

const RECORD_SEPARATOR = "\x1e";
const FIELD_SEPARATOR = "\x1f";

/**
 * 列出 HEAD 上最近的非 merge 提交（限定在 workspace 子树内）。
 * 返回 null 表示 git 不可用/目录不是仓库。
 */
export async function listRecentCommits(
  workspacePath: string,
  limit: number,
  signal?: AbortSignal,
): Promise<GitCommitMetadata[] | null> {
  const output = await runGit(
    workspacePath,
    [
      "log",
      `-n${Math.max(1, Math.floor(limit))}`,
      "--no-merges",
      "--no-decorate",
      "--no-show-signature",
      `--format=%H${FIELD_SEPARATOR}%h${FIELD_SEPARATOR}%an${FIELD_SEPARATOR}%aI${FIELD_SEPARATOR}%s${FIELD_SEPARATOR}%b${RECORD_SEPARATOR}`,
      "HEAD",
      "--",
      ".",
    ],
    signal ? { signal } : {},
  );
  if (output === null) {
    return null;
  }

  const commits: GitCommitMetadata[] = [];
  for (const rawRecord of output.split(RECORD_SEPARATOR)) {
    const record = rawRecord.replace(/^\r?\n/u, "");
    if (!record) continue;

    const fields: string[] = [];
    let cursor = 0;
    for (let field = 0; field < 5; field += 1) {
      const index = record.indexOf(FIELD_SEPARATOR, cursor);
      if (index < 0) break;
      fields.push(record.slice(cursor, index));
      cursor = index + 1;
    }
    fields.push(record.slice(cursor));
    if (fields.length < 6) continue;

    const [sha, shortSha, author, isoDate, subject, body] = fields;
    if (!sha || !/^[0-9a-f]{40,64}$/u.test(sha)) continue;
    const authoredAt = Date.parse(isoDate ?? "");
    if (!Number.isFinite(authoredAt) || authoredAt <= 0) continue;

    commits.push({
      sha,
      shortSha: (shortSha ?? sha.slice(0, 7)).trim(),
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
  const baseArgs = [
    "show",
    "--no-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-show-signature",
    "--relative",
    "--format=",
  ];
  const combined = await runGit(
    workspacePath,
    [...baseArgs, "--numstat", "--unified=2", sha, "--", "."],
    { ...(signal ? { signal } : {}), maxBuffer: GIT_MAX_BUFFER },
  );
  if (combined !== null) {
    return parseShowOutput(combined);
  }
  if (signal?.aborted) {
    return null;
  }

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
  const lines = output.split(/\r?\n/u);
  const files: GitChangedFile[] = [];
  let patchStart = lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.startsWith("diff --git ")) {
      patchStart = index;
      break;
    }
    const file = parseNumstatLine(line);
    if (file) files.push(file);
  }

  const rawPatch = lines.slice(patchStart).join("\n");
  const patchTruncated = rawPatch.length > MAX_PATCH_CHARS;
  const patch = patchTruncated ? rawPatch.slice(0, MAX_PATCH_CHARS) : rawPatch;
  return { files, patch, patchTruncated };
}

function parseNumstat(output: string): GitChangedFile[] {
  const files: GitChangedFile[] = [];
  for (const line of output.split(/\r?\n/u)) {
    const file = parseNumstatLine(line);
    if (file) files.push(file);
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
  const normalized = value
    .replaceAll(RECORD_SEPARATOR, "")
    .replaceAll(FIELD_SEPARATOR, "")
    .replace(/\r\n/gu, "\n")
    .trim();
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
