import { truncateDisplay } from "./app-terminal-width.js";
import type { TuiSelectionItem, TuiSelectionPreviewEntry } from "./types.js";

/**
 * 选择面板的只读预览投影（`/resume` 等）。
 *
 * 为什么是纯函数：预览只读，不参与 `filterSelectionItems` 匹配、不参与 `selectedIndex`、
 * 不参与 Enter 的 command 选择，也不新增任何状态存储。面板每次渲染按当前选中项重算，
 * 数据只来自调用方传进来的 `TuiSelectionItem`。
 */

/** 预览最多几行：面板挂在输入框上方，行数一多就把转写挤没了。 */
export const SELECTION_PREVIEW_MAX_LINES = 4;

/** 预览块与选项行之间的空行高度。 */
export const SELECTION_PREVIEW_GAP_ROWS = 1;

export type SelectionPreview = {
  lines: string[];
};

/**
 * 计算选中项的预览行。
 *
 * 数据优先级：调用方提供的 `preview`（角色/时间/摘要）→ 既有 `secondary` + `meta` 元数据。
 * 两条都没有就是没有预览（空历史、纯动作面板），返回 undefined，面板不渲染预览块。
 */
export function buildSelectionPreview(input: {
  contentWidth: number;
  items: readonly TuiSelectionItem[];
  selectedIndex: number;
}): SelectionPreview | undefined {
  const item = input.items[input.selectedIndex];
  if (!item) return undefined;

  const lines = previewLines(item)
    .map(normalizeLine)
    .filter((line) => line.length > 0)
    .slice(0, SELECTION_PREVIEW_MAX_LINES);
  if (lines.length === 0) return undefined;

  const width = Math.max(1, Math.floor(input.contentWidth));
  return { lines: lines.map((line) => truncateDisplay(line, width)) };
}

function previewLines(item: TuiSelectionItem): string[] {
  if (item.preview && item.preview.length > 0) {
    return item.preview.map(formatPreviewEntry);
  }
  // 调用方还没填消息预览时，退回既有 session 元数据：把行内被 55% 详情列挤掉的
  // 完整 id / 目录 / 时间 / 分叉来源摊开显示。不解析、不推断，也不冒充消息内容。
  if (!item.secondary || !item.meta) return [];
  return [item.secondary, item.meta];
}

function formatPreviewEntry(entry: TuiSelectionPreviewEntry): string {
  const label = [entry.time, entry.role]
    .filter((part): part is string => Boolean(part && part.trim()))
    .map((part) => part.trim())
    .join(" · ");
  return label ? `${label} · ${entry.text}` : entry.text;
}

/** 预览是单行文本节点：换行/制表在这里压成空格，避免撑高面板或错位。 */
function normalizeLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
