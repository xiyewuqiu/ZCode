/**
 * 创建项目弹窗的只读仓库画像（Tier 2）。
 *
 * 三条硬约束：
 * 1. **零副作用**：只读目录与根级清单，不建索引、不打开 SQLite、不写设置/开关、不调用模型。
 * 2. **复用索引扫描约定**：文件枚举直接走 `@zcode/context-engine` 的 `scanWorkspace`
 *    （黑名单目录/文件、`.gitignore`/`.zcodeignore`、不跟随符号链接、深度上限），
 *    这里不维护第二套忽略规则。
 * 3. **有界**：单次调用最多 `INSPECT_PROJECT_ROOTS_MAX_FILES` 个可索引文件或
 *    `INSPECT_PROJECT_ROOTS_MAX_MS` 毫秒，先到者置 `truncated`。多 root 共享同一预算。
 *
 * 画像只是「给创建弹窗的一行提示」，不是索引事实：拿不到（目录不可读、旧对端）就少显示，
 * 绝不猜、不建库、不写库。
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { scanWorkspace } from "@zcode/context-engine";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  InspectProjectRootsGit,
  InspectProjectRootsLanguage,
  InspectProjectRootsResult,
} from "#src/project/contract.js";

/** 默认文件上限：够判断「这是不是大仓库」，又不至于把弹窗拖成一次全量扫描。 */
const INSPECT_PROJECT_ROOTS_MAX_FILES = 5_000;
/** 默认挂钟预算：慢盘/网络盘上宁可少扫，也不让创建弹窗卡住。 */
const INSPECT_PROJECT_ROOTS_MAX_MS = 1_500;

const log = createServiceLogger("project.inspect");

/** 扫描器的日志口只用到 debug/warn；这里桥到服务日志，避免预览失败被静默吞掉。 */
const scanLogger = {
  debug: (...args: unknown[]) => log.debug(undefined, ...args),
  warn: (...args: unknown[]) => log.warn(undefined, ...args),
};

/**
 * 包管理器探测表：命中的文件名 → 展示名。
 *
 * 顺序即优先级（同一目录里 pnpm 与 npm 的锁文件可能同时存在，pnpm 更具体）。只读根目录，
 * 不递归——包里嵌套的 workspace 不该改写项目级判断。
 */
/** 项目文件后缀 → 展示名；只在根目录命中，不递归猜嵌套工程。 */
const PROJECT_FILE_SUFFIX_PROBES: ReadonlyArray<readonly [suffix: string, manager: string]> = [
  [".csproj", "dotnet"],
  [".fsproj", "dotnet"],
  [".vbproj", "dotnet"],
  [".sln", "dotnet"],
];

/** 展示顺序：越具体的包管理器越靠前（pnpm 优先于 npm，锁文件优先于 package.json）。 */
const PACKAGE_MANAGER_ORDER = [
  "pnpm",
  "yarn",
  "bun",
  "npm",
  "cargo",
  "go",
  "composer",
  "bundler",
  "poetry",
  "uv",
  "pip",
  "gradle",
  "maven",
  "dotnet",
] as const;

const PACKAGE_MANAGER_PROBES: ReadonlyArray<readonly [file: string, manager: string]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["pnpm-workspace.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["npm-shrinkwrap.json", "npm"],
  ["package-lock.json", "npm"],
  ["Cargo.lock", "cargo"],
  ["Cargo.toml", "cargo"],
  ["go.mod", "go"],
  ["composer.json", "composer"],
  ["Gemfile", "bundler"],
  ["poetry.lock", "poetry"],
  ["uv.lock", "uv"],
  ["requirements.txt", "pip"],
  ["Pipfile", "pip"],
  ["build.gradle", "gradle"],
  ["build.gradle.kts", "gradle"],
  ["pom.xml", "maven"],
  // `package.json` 只说明「这是个 Node 项目」，放最后：有更具体的锁文件时不该抢第一位。
  ["package.json", "npm"],
];

export interface InspectProjectRootsOptions {
  /** 覆盖默认文件上限（测试注入小值用）。 */
  maxFiles?: number;
  /** 覆盖默认挂钟预算（测试注入用）。 */
  maxMs?: number;
  /** 只在测试里注入时钟；生产不传。 */
  now?: () => number;
}

/** 校验并规范化 roots：必须是绝对路径，去重保持顺序。 */
export function normalizeInspectRoots(roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of roots) {
    const path = raw.trim();
    if (!path) continue;
    if (!isAbsolute(path)) throw new Error("project.absolute-path-required");
    const key = resolve(path);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
  }
  return normalized;
}

/**
 * 探测 Git 仓库与分支。
 *
 * 支持普通仓库（`.git` 目录）与 worktree/submodule（`.git` 文件里写 `gitdir: <path>`）。
 * 分支只读 `HEAD`：`ref: refs/heads/x` 取 x，游离头取短 hash。任何读取失败都退回
 * `{ isRepo: true }`（是仓库但分支未知），不因为读不到 HEAD 就说「不是仓库」。
 */
async function inspectGitRoot(root: string): Promise<InspectProjectRootsGit | null> {
  const dotGit = join(root, ".git");
  let headPath: string | null = null;
  try {
    const info = await stat(dotGit);
    if (info.isDirectory()) {
      headPath = join(dotGit, "HEAD");
    } else if (info.isFile()) {
      const content = await readFile(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/mu.exec(content.trim());
      if (match?.[1]) {
        // worktree 的 gitdir 可能是相对 root 的路径；按 git 语义相对 `.git` 文件所在目录解析。
        headPath = join(dirname(dotGit), match[1].trim(), "HEAD");
      }
    }
  } catch {
    return null;
  }
  if (!headPath) return { isRepo: true };
  try {
    const head = (await readFile(headPath, "utf8")).trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/u.exec(head);
    if (ref?.[1]) return { isRepo: true, branch: ref[1] };
    // 游离头（detached）：显示短 hash，比空分支名有用。
    if (/^[0-9a-f]{7,40}$/iu.test(head)) return { isRepo: true, branch: head.slice(0, 7) };
    return { isRepo: true };
  } catch {
    log.debug(undefined, "读取 Git HEAD 失败，仅报告是仓库", { root });
    return { isRepo: true };
  }
}

/**
 * 根级清单探测包管理器；同一 manager 只保留一次，顺序按 `PACKAGE_MANAGER_ORDER`。
 *
 * 每个 root 只 `readdir` 一次，不再为 20 个候选文件各打一次 `stat`（大仓库根目录下
 * 19 次并发 stat 的声音比一次目录列举更响）。后缀探测（*.csproj / *.sln）也复用这批
 * 目录项，不额外读盘。只读根目录，不递归：嵌套 workspace 不该改写项目级判断。
 */
async function detectPackageManagers(roots: readonly string[]): Promise<string[]> {
  const detected = new Set<string>();
  for (const root of roots) {
    let names: string[];
    try {
      const entries = await readdir(root, { withFileTypes: true });
      // symlink 到文件也算清单文件；目录同名不算（避免把名为 package.json 的目录当项目）。
      names = entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
    } catch {
      // 目录不可读/已删除：画像其余部分照常返回，不因为探测失败整体报错。
      continue;
    }
    const nameSet = new Set(names);
    for (const [file, manager] of PACKAGE_MANAGER_PROBES) {
      if (nameSet.has(file)) detected.add(manager);
    }
    for (const name of names) {
      const lower = name.toLowerCase();
      for (const [suffix, manager] of PROJECT_FILE_SUFFIX_PROBES) {
        if (lower.endsWith(suffix)) detected.add(manager);
      }
    }
  }
  const order = new Map<string, number>(
    PACKAGE_MANAGER_ORDER.map((manager, index) => [manager, index] as const),
  );
  const fallback = PACKAGE_MANAGER_ORDER.length;
  return [...detected].sort(
    (left, right) => (order.get(left) ?? fallback) - (order.get(right) ?? fallback),
  );
}

/**
 * 采集仓库画像。
 *
 * `roots` 必须是已规范化的绝对路径；调用方负责校验（服务层做 strict schema + 绝对路径检查）。
 */
export async function inspectProjectRoots(
  roots: readonly string[],
  options: InspectProjectRootsOptions = {},
): Promise<InspectProjectRootsResult> {
  const now = options.now ?? Date.now;
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? INSPECT_PROJECT_ROOTS_MAX_FILES));
  const maxMs = Math.max(0, Math.floor(options.maxMs ?? INSPECT_PROJECT_ROOTS_MAX_MS));
  const startedAt = now();

  const languageCounts = new Map<string, number>();
  let fileCount = 0;
  let truncated = false;

  for (const root of roots) {
    if (fileCount >= maxFiles) {
      truncated = true;
      break;
    }
    const remainingMs = maxMs - (now() - startedAt);
    if (remainingMs <= 0) {
      truncated = true;
      break;
    }
    const remainingFiles = maxFiles - fileCount;
    let scan;
    try {
      // 多扫 1 个文件用于区分「刚好到上限」和「确实还有更多」：
      // 扫描器在收满 maxFiles 时就置 truncated，直接传 remainingFiles 会把等量文件误报成截断。
      scan = await scanWorkspace({
        workspacePath: root,
        maxFiles: remainingFiles + 1,
        extraIgnore: [],
        logger: scanLogger,
        maxMs: remainingMs,
      });
    } catch (error) {
      log.debug(undefined, "仓库画像扫描失败，跳过该目录", {
        root,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const usable = scan.files.length > remainingFiles ? scan.files.slice(0, remainingFiles) : scan.files;
    for (const file of usable) {
      fileCount += 1;
      // 纯文本（markdown/yaml…）没有 AST 语言：只计入文件总数，不进语言分布。
      if (file.language) {
        languageCounts.set(file.language, (languageCounts.get(file.language) ?? 0) + 1);
      }
    }
    if (scan.truncated) {
      truncated = true;
      break;
    }
  }

  const languages: InspectProjectRootsLanguage[] = [...languageCounts.entries()]
    .map(([id, files]) => ({ id, files }))
    .sort((left, right) => right.files - left.files || left.id.localeCompare(right.id));

  let git: InspectProjectRootsGit | null = roots.length ? { isRepo: false } : null;
  for (const root of roots) {
    const info = await inspectGitRoot(root);
    if (info?.isRepo) {
      git = info;
      break;
    }
  }

  return {
    languages,
    fileCount,
    truncated,
    git,
    packageManagers: await detectPackageManagers(roots),
  };
}
