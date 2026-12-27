import type { ContextQueryItem, ContextSymbolKind } from "./contract.js";

/**
 * 检索结果共用的片段裁剪与符号类型判断。
 *
 * hybrid 与 literal/regex 两条检索路都需要同一套「片段最多 85 行 / 3.6k 字符」与
 * 同文件最多 3 段的约束；放在独立模块避免两条路各写一份而漂移。
 */

export const MAX_SNIPPET_LINES = 85;
export const MAX_ITEMS_PER_FILE = 3;
const MAX_SNIPPET_CHARS = 3_600;

const CONTEXT_SYMBOL_KIND_SET: ReadonlySet<string> = new Set<ContextSymbolKind>([
  "class",
  "function",
  "method",
  "interface",
  "type",
  "enum",
  "variable",
  "import",
  "export",
]);

export function isContextSymbolKind(value: string | undefined): value is ContextSymbolKind {
  return typeof value === "string" && CONTEXT_SYMBOL_KIND_SET.has(value);
}

export function clampSnippet(text: string): string {
  const lines = text.split(/\r?\n/u);
  const sliced =
    lines.length > MAX_SNIPPET_LINES
      ? `${lines.slice(0, MAX_SNIPPET_LINES).join("\n")}\n...`
      : text;
  if (sliced.length <= MAX_SNIPPET_CHARS) return sliced;
  return `${sliced.slice(0, MAX_SNIPPET_CHARS)}\n...`;
}

export interface ExactMatch {
  startOffset: number;
  /** 正则与 indexOf 都按 UTF-16 计数，右端不含在命中内。 */
  endOffset: number;
}

interface ExactWindow<T> {
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  lineStart: number;
  lineEnd: number;
  owner: T | undefined;
  score: number;
}

/** 原文只走一遍；索引切片只参与归属判断，不能用它的起始行平移实时命中。 */
export function exactMatchSnippets<T extends { startLine: number; endLine: number }>(
  text: string,
  matches: readonly ExactMatch[],
  chunks: readonly T[],
) {
  const windows: ExactWindow<T>[] = [];
  let line = 1;
  let lineStart = 0;
  let nextBreak = text.indexOf("\n");
  const advanceTo = (offset: number): void => {
    while (nextBreak >= 0 && nextBreak < offset) {
      line += 1;
      lineStart = nextBreak + 1;
      nextBreak = text.indexOf("\n", lineStart);
    }
  };
  for (const { startOffset, endOffset } of matches) {
    advanceTo(startOffset);
    const startLine = line;
    const firstLineStart = lineStart;
    // 结束在换行符上不占下一行；零宽命中则属于光标所在行，包括文件末尾空行。
    advanceTo(Math.max(startOffset, endOffset - 1));
    const endLine = line;
    const lineEnd = nextBreak < 0 ? text.length : nextBreak;
    const owner = chunks.find((chunk) => startLine >= chunk.startLine && endLine <= chunk.endLine);
    const previous = windows.at(-1);
    // 相距太远的命中不能用首行 + 84 伪造尾行，也不能把后一个命中藏在裁剪区之外。
    if (
      previous && previous.owner === owner &&
      endLine - previous.startLine < MAX_SNIPPET_LINES &&
      endOffset - previous.startOffset <= MAX_SNIPPET_CHARS
    ) {
      previous.endLine = endLine;
      previous.endOffset = endOffset;
      previous.lineEnd = lineEnd;
      previous.score += 1;
    } else {
      windows.push({
        startLine, endLine, startOffset, endOffset, lineStart: firstLineStart, lineEnd, owner, score: 1,
      });
    }
  }
  return windows.map(({ startLine, endLine, startOffset, endOffset, lineStart, lineEnd, owner, score }) => {
    // 长前缀会把命中本身挤出预览。优先保留匹配原文，再给同一行剩余内容分配预算。
    const from = endOffset - lineStart <= MAX_SNIPPET_CHARS ? lineStart : startOffset;
    let to = Math.min(lineEnd, from + MAX_SNIPPET_CHARS);
    if (to < lineEnd && /[\uD800-\uDBFF]/u.test(text[to - 1] ?? "")) to -= 1;
    // 只裁展示窗口，不把跨行原文中的 CRLF 改写成 LF，也不把裁剪位置当作匹配尾行。
    const snippet = text.slice(from, to).split("\n", MAX_SNIPPET_LINES).join("\n").replace(/\r$/u, "");
    return { startLine, endLine, snippet, owner, score };
  });
}

/**
 * 同文件区间去重：最多保留 `maxItems` 个互不重叠的片段。
 * 保持输入顺序（调用方已排序），越界/重叠的候选直接丢弃。
 */
export function selectNonOverlappingItems(
  sorted: readonly ContextQueryItem[],
  limit: number,
  maxItemsPerFile = MAX_ITEMS_PER_FILE,
): ContextQueryItem[] {
  const perFileCount = new Map<string, number>();
  const perFileRanges = new Map<string, Array<[number, number]>>();
  const items: ContextQueryItem[] = [];
  for (const item of sorted) {
    if (items.length >= limit) break;
    const count = perFileCount.get(item.filePath) ?? 0;
    if (count >= maxItemsPerFile) continue;
    const ranges = perFileRanges.get(item.filePath) ?? [];
    if (ranges.some(([start, end]) => item.startLine <= end && item.endLine >= start)) continue;
    ranges.push([item.startLine, item.endLine]);
    perFileRanges.set(item.filePath, ranges);
    perFileCount.set(item.filePath, count + 1);
    items.push(item);
  }
  return items;
}
