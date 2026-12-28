import type { DiffHunk } from "@zcode/contracts";
import type { FileTouchLineRange } from "./contract.types.js";

export function validRanges(ranges: readonly FileTouchLineRange[]): boolean {
  return ranges.every(({ start, end }) => Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(end) && end > 0);
}

export function mergeRanges(ranges: readonly FileTouchLineRange[]): FileTouchLineRange[] {
  const sorted = ranges.map(({ start, end }) => start <= end ? { start, end } : { start: end, end: start })
    .sort((left, right) => left.start - right.start);
  const merged: FileTouchLineRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end);
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

/** 任一侧整文件即相交；两侧有范围但不相交返回 undefined。 */
export function intersectRanges(
  left: readonly FileTouchLineRange[],
  right: readonly FileTouchLineRange[],
): FileTouchLineRange[] | undefined {
  // 非法行号不是“缺少范围”，不得退化成整文件告警。
  if (!validRanges(left) || !validRanges(right)) return undefined;
  if (left.length === 0 || right.length === 0) return [];
  const overlaps: FileTouchLineRange[] = [];
  const a = mergeRanges(left);
  const b = mergeRanges(right);
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const start = Math.max(a[i]!.start, b[j]!.start);
    const end = Math.min(a[i]!.end, b[j]!.end);
    if (start <= end) overlaps.push({ end, start });
    if (a[i]!.end < b[j]!.end) i++;
    else j++;
  }
  return overlaps.length === 0 ? undefined : overlaps;
}

export function lineRangesOf(hunks: readonly DiffHunk[]): FileTouchLineRange[] {
  const ranges: FileTouchLineRange[] = [];
  for (const hunk of hunks) {
    let cursor = Math.max(1, hunk.newStart);
    if (!hunk.lines.length) {
      ranges.push({ start: cursor, end: cursor + Math.max(1, hunk.newLines) - 1 });
      continue;
    }
    // 工具生成的 hunk 含三行展示上下文。直接用 newLines 会把相邻但不相交的两次编辑判为冲突。
    let start: number | undefined;
    const finish = () => {
      if (start !== undefined) ranges.push({ start, end: Math.max(start, cursor - 1) });
      start = undefined;
    };
    for (const line of hunk.lines) {
      if (line.startsWith(" ")) {
        finish();
        cursor++;
      } else if (line.startsWith("+") || line.startsWith("-")) {
        start ??= cursor;
        if (line.startsWith("+")) cursor++;
      }
    }
    finish();
  }
  return mergeRanges(ranges);
}
