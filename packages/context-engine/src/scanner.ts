import type { Dirent } from "node:fs";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import ignoreModule from "ignore";
import type { Ignore, Options } from "ignore";
import type { ContextEngineLogger } from "./contract.js";
import {
  detectFileKind,
  isBlacklistedDirectory,
  isBlacklistedFile,
  type ContextLanguage,
} from "./languages.js";
import { yieldToEventLoop } from "./async.js";
import { toWorkspaceRelative } from "./paths.js";

// ignore 是 CJS 默认导出函数；NodeNext + verbatimModuleSyntax 下 TS 会把它降级成命名空间类型，
// 这里显式恢复可调用签名，运行时的 default import 仍是 module.exports 函数。
const ignore = ignoreModule as unknown as (options?: Options) => Ignore;

const MAX_DIRECTORY_DEPTH = 40;
const YIELD_EVERY_ENTRIES = 256;

type IgnoreMatcher = ReturnType<typeof ignore>;

export interface ScannedFile {
  /** workspace 相对 POSIX 路径。 */
  path: string;
  language: ContextLanguage | null;
  textOnly: boolean;
}

export interface ScanOptions {
  workspacePath: string;
  maxFiles: number;
  extraIgnore: readonly string[];
  logger: ContextEngineLogger;
  /**
   * 可选的挂钟预算（毫秒）。到时立即停止并置 `truncated = true`。
   *
   * 只给只读预览用（创建项目时的仓库画像）：索引构建不传它，仍以 `maxFiles` 为唯一边界，
   * 避免慢盘上把一次构建切成「时间不够」的半成品。目录和条目 I/O 返回后及事件循环让步时检查，
   * 不额外引入计时器，也不把已经发生的遍历错误覆盖为单纯超时。
   */
  maxMs?: number;
}

export interface ScanResult {
  files: ScannedFile[];
  /** 只表示命中 `maxFiles` / `maxMs`，到达文件上限即停止；要判断是否恰好满额，调用方多探一项。 */
  truncated: boolean;
  /** 遍历或规则不完整，不能用 files 的差集删除旧数据。与预算独立，两者可同时为真。 */
  incomplete?: boolean;
  /** 无法读取的目录（workspace 相对 POSIX 路径；空字符串表示 workspace 根）。 */
  unreadableDirectories?: string[];
}

interface DirectoryEntry {
  absolutePath: string;
  relativePath: string;
  depth: number;
  inherited: IgnoreMatcher;
}

/**
 * 广度优先扫描：浅层文件优先进入索引，命中 maxFiles 时结果更稳定。
 * 目录按名称排序，保证同一 workspace 的索引顺序和缓存可复现。
 */
export async function scanWorkspace(options: ScanOptions): Promise<ScanResult> {
  const files: ScannedFile[] = [];
  const unreadableDirectories: string[] = [];
  let incomplete = false;
  let truncated = false;
  const maxFiles = normalizeFileBudget(options.maxFiles);
  const deadline = resolveDeadline(options.maxMs);
  const expired = () => deadline !== null && Date.now() >= deadline;
  if (maxFiles === 0 || expired()) {
    // 预算为零时不读取工作区，也不能把结果当作完整空仓。
    return { files, truncated: true, incomplete, unreadableDirectories };
  }

  let inherited: IgnoreMatcher;
  try {
    inherited = createRootIgnore(options.extraIgnore);
  } catch (error) {
    // 额外规则损坏不等于目录不可读；也不能绕过规则继续扫描。
    options.logger.warn("context-engine: invalid extra ignore rules; scan is incomplete", error);
    return { files, truncated, incomplete: true, unreadableDirectories };
  }
  const queue: DirectoryEntry[] = [
    { absolutePath: options.workspacePath, relativePath: "", depth: 0, inherited },
  ];
  let head = 0;
  let entryCount = 0;
  while (head < queue.length && !truncated) {
    if (expired()) {
      truncated = true;
      break;
    }
    const directory = queue[head];
    head += 1;
    if (!directory) {
      continue;
    }

    let entries: Dirent[];
    let gitignore: IgnoreMatcher;
    try {
      // BFS 入队后目录可能已被换成软链，不能沿新目标读取规则或枚举工作区外的文件。
      if (directory.depth && !(await lstat(directory.absolutePath)).isDirectory()) {
        throw new Error("directory changed during traversal");
      }
      entries = await readdir(directory.absolutePath, { withFileTypes: true });
      // 小目录也可能在一次远程读取中用完整个预算，不能只等第 256 条或下一个目录。
      if (expired()) {
        truncated = true;
        break;
      }
      gitignore = await loadDirectoryIgnore(directory.absolutePath, directory.depth, directory.inherited, entries);
    } catch (error) {
      // 读不到目录或规则时只跳过这棵子树。即使随后用完预算，也不能用截断标志覆盖遍历故障。
      addUnreadableDirectory(unreadableDirectories, directory.relativePath);
      incomplete = true;
      options.logger.warn(
        `context-engine: cannot read directory or ignore rules in ${directory.relativePath || "."}; scan is incomplete`,
        error,
      );
      truncated = expired();
      continue;
    }
    if (expired()) {
      truncated = true;
      break;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    for (const entry of entries) {
      entryCount += 1;
      if (entryCount % YIELD_EVERY_ENTRIES === 0) {
        await yieldToEventLoop();
        // 已有让步点顺手检查预算：慢盘上一个超大目录也能在 256 条内收敛。
        if (expired()) {
          truncated = true;
          break;
        }
      }
      const relativePath = directory.relativePath
        ? `${directory.relativePath}/${entry.name}`
        : entry.name;

      // readdir({ withFileTypes: true }) 在网络盘/某些 FUSE 实现上会返回
      // DT_UNKNOWN。直接把这种条目当「非文件」会造成静默漏扫；只对未知类型补一次
      // lstat，权限/I/O 错误则标记不完整，不能伪装成正常跳过。
      if (entry.isSymbolicLink()) continue;
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (!isDirectory && !isFile) {
        try {
          const info = await lstat(join(directory.absolutePath, entry.name));
          isDirectory = info.isDirectory();
          isFile = info.isFile();
        } catch (error) {
          // 已枚举的未知条目消失也不能证明其整棵子树已删除。
          incomplete = true;
          addUnreadableDirectory(unreadableDirectories, directory.relativePath);
          options.logger.warn(
            `context-engine: cannot inspect directory entry ${relativePath}; scan is incomplete`,
            error,
          );
        }
        if (expired()) {
          truncated = true;
          break;
        }
      }

      if (isDirectory) {
        // 先判排除，再判深度；本就被忽略的目录不影响可见文件的完整性。
        if (isBlacklistedDirectory(entry.name) || gitignore.ignores(`${relativePath}/`)) continue;
        if (directory.depth >= MAX_DIRECTORY_DEPTH) {
          incomplete = true;
          options.logger.warn(`context-engine: directory depth limit at ${relativePath}; scan is incomplete`);
          continue;
        }
        queue.push({
          absolutePath: join(directory.absolutePath, entry.name),
          relativePath,
          depth: directory.depth + 1,
          inherited: gitignore,
        });
        continue;
      }

      if (!isFile || isBlacklistedFile(entry.name) || gitignore.ignores(relativePath)) continue;
      const kind = detectFileKind(relativePath);
      if (!kind) continue;
      files.push({ path: relativePath, language: kind.language, textOnly: kind.textOnly });
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
    }
  }

  return { files, truncated, incomplete, unreadableDirectories };
}

function normalizeFileBudget(value: number): number {
  if (!Number.isFinite(value)) return value === Number.POSITIVE_INFINITY ? Number.MAX_SAFE_INTEGER : 0;
  return Math.max(0, Math.floor(value));
}

function resolveDeadline(maxMs: number | undefined): number | null {
  if (maxMs === undefined || maxMs === Number.POSITIVE_INFINITY) return null;
  if (!Number.isFinite(maxMs)) return Date.now();
  return Date.now() + Math.max(0, Math.floor(maxMs));
}

function addUnreadableDirectory(directories: string[], relativePath: string): void {
  if (!directories.includes(relativePath)) directories.push(relativePath);
}

function createRootIgnore(extraIgnore: readonly string[]): IgnoreMatcher {
  // 输入只来自 readdir 或经工作区边界校验的相对路径。ignore 默认还会拒绝合法的 `.../` 目录。
  const matcher = ignore({ allowRelativePaths: true });
  for (const pattern of extraIgnore) {
    if (typeof pattern !== "string") throw new TypeError("context-engine: invalid ignore pattern");
    matcher.add(pattern);
  }
  return matcher;
}

/** 全量和增量共用规则顺序：额外规则 → 根 .gitignore → 根 .zcodeignore → 各级 .gitignore。 */
async function loadDirectoryIgnore(
  absolutePath: string,
  depth: number,
  inherited: IgnoreMatcher,
  entries?: readonly Dirent[],
): Promise<IgnoreMatcher> {
  let matcher = inherited;
  const names = depth === 0 ? [".gitignore", ".zcodeignore"] : [".gitignore"];
  for (const name of names) {
    // 全量已有目录快照；增量只探测祖先规则，不能为了单文件变更遍历整个目录。
    if (entries && !entries.some((entry) => entry.name === name)) continue;
    const path = join(absolutePath, name);
    try {
      if (!(await lstat(path)).isFile()) continue; // 不跟随规则文件软链。
    } catch (error) {
      // 只有尚未见过的可选规则文件可以缺席。列出或确认存在后又读不到，规则已不可信。
      if (!entries && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const content = (await readFile(path, "utf8")).replace(/^\uFEFF/u, "");
    // 写时复制：子目录的否定规则必须和祖先规则按顺序求值，但不能泄漏到其他 BFS 分支。
    if (matcher === inherited) matcher = ignore({ allowRelativePaths: true }).add(inherited);
    if (!depth) {
      matcher.add(content);
      continue;
    }
    // matcher 只用于本子树。用固定层数而非目录名作前缀，避免 [id]、! 等合法目录名被当成 glob。
    const base = `/${"*/".repeat(depth)}`;
    const patterns: string[] = [];
    for (const line of content.split(/\r?\n/u)) {
      const pattern = prefixGitignoreLine(line, base);
      if (pattern) patterns.push(pattern);
    }
    matcher.add(patterns);
  }
  return matcher;
}

function prefixGitignoreLine(line: string, base: string): string | null {
  // 前导空格和转义的尾空格都是文件名的一部分；只有行首的 # / ! 才有特殊意义。
  if (line.startsWith("#")) return null;
  const negated = line.startsWith("!");
  const pattern = (negated ? line.slice(1) : line).replace(/(?<!\\) +$/u, "");
  if (!pattern || pattern === "/") return null;
  // 仅末尾有斜杠的 foo/ 与 foo 一样匹配任意深度，/foo/ 才锚定在规则文件所在层。
  const relative = /\/(?!$)/u.test(pattern) ? pattern.replace(/^\//u, "") : `**/${pattern}`;
  return `${negated ? "!" : ""}${base}${relative}`;
}

async function requireWorkspaceDirectory(workspacePath: string): Promise<void> {
  if (!(await stat(workspacePath)).isDirectory()) throw new Error("context-engine: workspace is not a directory");
}

async function loadChangeDirectory(
  directory: string,
  depth: number,
  inherited: IgnoreMatcher,
): Promise<IgnoreMatcher | null> {
  if (depth === 0) {
    await requireWorkspaceDirectory(directory);
  } else {
    try {
      if (!(await lstat(directory)).isDirectory()) return null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
    }
  }
  return loadDirectoryIgnore(directory, depth, inherited);
}

/** 增量只沿变更路径加载祖先规则。false 意味着调用方可删除旧行，未知或不可读必须抛错。 */
export function createChangeFilter(workspacePath: string, extraIgnore: readonly string[], signal: AbortSignal) {
  const root = createRootIgnore(extraIgnore);
  // 精确查询也会并发复核多条路径。同批共享正在读取的规则，避免同目录拿到不同版本。
  const directories = new Map<string, Promise<IgnoreMatcher | null>>();
  return async (path: string): Promise<boolean> => {
    if (toWorkspaceRelative(workspacePath, path) !== path) {
      throw new Error(`context-engine: invalid workspace-relative change path ${path}`);
    }
    const parts = path.split("/");
    if (isBlacklistedFile(parts.at(-1)!) || parts.slice(0, -1).some(isBlacklistedDirectory)) return false;
    let inherited = root;
    let directory = workspacePath;
    let relativePath = "";
    for (const [depth, part] of parts.entries()) {
      signal.throwIfAborted();
      if (depth > MAX_DIRECTORY_DEPTH) throw new Error(`context-engine: directory depth limit at ${relativePath}`);
      let pending = directories.get(directory);
      if (!pending) {
        pending = loadChangeDirectory(directory, depth, inherited);
        directories.set(directory, pending);
      }
      const matcher = await pending;
      signal.throwIfAborted();
      if (!matcher) {
        // 根规则可能已缓存，不能把批次中途的工作区失联误判为每个子目录都被删除。
        await requireWorkspaceDirectory(workspacePath);
        return false;
      }
      relativePath += part + (depth < parts.length - 1 ? "/" : "");
      if (matcher.ignores(relativePath)) return false;
      inherited = matcher;
      directory = join(directory, part);
    }
    return true;
  };
}
