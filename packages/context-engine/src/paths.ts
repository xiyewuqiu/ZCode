import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * 索引内部统一使用 POSIX 相对路径（`/` 分隔、相对 workspace 根），
 * 避免 Windows 反斜杠进入缓存、图边和查询结果。
 */

export function normalizePosix(value: string): string {
  const segments = value.split("/");
  const stack: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      const last = stack[stack.length - 1];
      if (last !== undefined && last !== "..") {
        stack.pop();
      } else {
        stack.push("..");
      }
      continue;
    }
    stack.push(segment);
  }
  return stack.join("/");
}

export function joinPosix(...parts: readonly string[]): string {
  return normalizePosix(parts.filter((part) => part.length > 0).join("/"));
}

export function dirnamePosix(value: string): string {
  const index = value.lastIndexOf("/");
  if (index < 0) {
    return ".";
  }
  const head = value.slice(0, index);
  return head.length > 0 ? head : ".";
}

export function basenamePosix(value: string): string {
  const index = value.lastIndexOf("/");
  return index < 0 ? value : value.slice(index + 1);
}

/** 从扩展名中提取（含点），目录名里的点不算。 */
export function extensionPosix(value: string): string {
  const slash = value.lastIndexOf("/");
  const dot = value.lastIndexOf(".");
  if (dot <= slash) {
    return "";
  }
  return value.slice(dot);
}

/** 将调用方传入的绝对/相对路径归一化为 workspace 相对的 POSIX 路径。 */
export function toWorkspaceRelative(workspacePath: string, filePath: string): string | null {
  // 路径两端的空格可能就是文件名的一部分；trim 会把 watcher 的定向变更改写成另一条路径，
  // 造成「只更新了相邻文件」的假成功。只拒绝真正的空字符串，路径内容交给 path API 规范化。
  if (filePath.length === 0) {
    return null;
  }
  const absolute = isAbsolute(filePath) ? filePath : resolve(workspacePath, filePath);
  const rel = relative(workspacePath, absolute);
  if (!rel || isAbsolute(rel)) {
    return null;
  }
  const normalized = rel.split(sep).join("/");
  // 只按完整的 `..` 段判越界；`..foo` 是 workspace 内的合法文件名，不能误拒绝。
  if (normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized.length > 0 ? normalized : null;
}
