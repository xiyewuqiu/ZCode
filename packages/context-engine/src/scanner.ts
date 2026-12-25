import type { Dirent } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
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
   * 避免慢盘上把一次构建切成「时间不够」的半成品。判定点只放在目录边界和已有的事件循环让步处，
   * 不额外引入计时器——扫描本身不阻塞事件循环，超时最多多扫一个目录批次的条目。
   */
  maxMs?: number;
}

export interface ScanResult {
  files: ScannedFile[];
  /** 是否提前停止：`maxFiles` 上限或 `maxMs` 预算先到都算。 */
  truncated: boolean;
}

interface DirectoryEntry {
  absolutePath: string;
  relativePath: string;
}

/**
 * 广度优先扫描：浅层文件优先进入索引，命中 maxFiles 时结果更稳定。
 * 目录按名称排序，保证同一 workspace 的索引顺序和缓存可复现。
 */
export async function scanWorkspace(options: ScanOptions): Promise<ScanResult> {
  const gitignore = ignore();
  if (options.extraIgnore.length > 0) {
    gitignore.add([...options.extraIgnore]);
  }

  const files: ScannedFile[] = [];
  const queue: DirectoryEntry[] = [{ absolutePath: options.workspacePath, relativePath: "" }];
  let head = 0;
  let truncated = false;
  let entryCount = 0;
  const deadline = options.maxMs === undefined ? null : Date.now() + Math.max(0, options.maxMs);
  const expired = () => deadline !== null && Date.now() >= deadline;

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
    try {
      entries = await readdir(directory.absolutePath, { withFileTypes: true });
    } catch (error) {
      options.logger.debug(`context-engine: cannot read directory ${directory.relativePath}`, error);
      continue;
    }

    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    // 先列目录再按需读 .gitignore / .zcodeignore：避免为每个目录都触发一次 ENOENT 读。
    if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      await addNestedIgnoreFile(gitignore, directory, ".gitignore");
    }
    if (
      !directory.relativePath &&
      entries.some((entry) => entry.name === ".zcodeignore" && entry.isFile())
    ) {
      await addNestedIgnoreFile(gitignore, directory, ".zcodeignore");
    }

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
      // 不跟随 symlink，避免循环目录和越界读取。
      if (entry.isSymbolicLink()) {
        continue;
      }
      const relativePath = directory.relativePath
        ? `${directory.relativePath}/${entry.name}`
        : entry.name;

      if (entry.isDirectory()) {
        if (isBlacklistedDirectory(entry.name)) {
          continue;
        }
        if (relativePath.split("/").length > MAX_DIRECTORY_DEPTH) {
          continue;
        }
        if (isIgnored(gitignore, relativePath, true)) {
          continue;
        }
        queue.push({
          absolutePath: join(directory.absolutePath, entry.name),
          relativePath,
        });
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }
      if (isBlacklistedFile(entry.name)) {
        continue;
      }
      if (isIgnored(gitignore, relativePath, false)) {
        continue;
      }
      const kind = detectFileKind(relativePath);
      if (!kind) {
        continue;
      }
      files.push({ path: relativePath, language: kind.language, textOnly: kind.textOnly });
      if (files.length >= options.maxFiles) {
        truncated = true;
        break;
      }
    }
  }

  return { files, truncated };
}

function isIgnored(gitignore: IgnoreMatcher, relativePath: string, isDirectory: boolean): boolean {
  if (gitignore.ignores(relativePath)) {
    return true;
  }
  return isDirectory ? gitignore.ignores(`${relativePath}/`) : false;
}

/**
 * 嵌套 .gitignore 的规则按所在目录加前缀后合并到同一个 matcher：
 * git 语义要求子目录规则相对该目录解释，`ignore` 包本身不维护目录层级。
 */
async function addNestedIgnoreFile(
  gitignore: IgnoreMatcher,
  directory: DirectoryEntry,
  filename: ".gitignore" | ".zcodeignore",
): Promise<void> {
  const ignorePath = join(directory.absolutePath, filename);
  let content: string;
  try {
    content = await readFile(ignorePath, "utf8");
  } catch {
    return;
  }

  const patterns: string[] = [];
  for (const line of content.split(/\r?\n/u)) {
    const pattern = prefixGitignoreLine(line, directory.relativePath);
    if (pattern) {
      patterns.push(pattern);
    }
  }
  if (patterns.length > 0) {
    gitignore.add(patterns);
  }
}

function prefixGitignoreLine(line: string, baseDirectory: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }

  let pattern = trimmed;
  let negated = false;
  if (pattern.startsWith("!")) {
    negated = true;
    pattern = pattern.slice(1);
  }
  const anchored = pattern.startsWith("/");
  if (anchored) {
    pattern = pattern.slice(1);
  }
  if (!pattern) {
    return null;
  }

  // 无斜杠的 pattern 在 gitignore 中匹配任意深度；加前缀后需要显式补 `**/`，
  // 否则 `sub/.gitignore` 里的 `foo` 会错误地只匹配 `sub/foo`。
  const relative = anchored || pattern.includes("/") ? pattern : `**/${pattern}`;
  let prefixed: string;
  if (baseDirectory) {
    prefixed = `${baseDirectory}/${relative}`;
  } else if (anchored) {
    prefixed = `/${pattern}`;
  } else {
    prefixed = relative;
  }
  return negated ? `!${prefixed}` : prefixed;
}
