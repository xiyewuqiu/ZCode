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
