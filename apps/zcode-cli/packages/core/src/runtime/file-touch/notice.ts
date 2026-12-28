import type { FileTouchConflict, FileTouchLineRange } from "./contract.types.js";

export const MAX_CONFLICTS_PER_NOTICE = 8;

export function formatFileConflictNotice(conflicts: readonly FileTouchConflict[]): string {
  const shown = conflicts.slice(0, MAX_CONFLICTS_PER_NOTICE);
  const lines = [
    "<file-conflict-notice>",
    "<note>Another session modified a file you edited earlier in this workspace. Re-read it before your next write; no diff is included.</note>",
  ];
  for (const conflict of shown) {
    const attributes = [
      `path="${escapeXmlText(conflict.path)}"`,
      `tool="${escapeXmlText(conflict.toolName)}"`,
      `session="${escapeXmlText(String(conflict.sessionId))}"`,
    ];
    const range = formatRanges(conflict.overlaps);
    if (range) attributes.push(`overlap="${range}"`);
    if (conflict.intent) attributes.push(`intent="${escapeXmlText(conflict.intent)}"`);
    lines.push(`<conflict ${attributes.join(" ")} />`);
  }
  if (conflicts.length > shown.length) {
    lines.push(`<omitted count="${conflicts.length - shown.length}" />`);
  }
  lines.push("</file-conflict-notice>");
  return lines.join("\n");
}

function formatRanges(ranges: readonly FileTouchLineRange[]): string | undefined {
  if (ranges.length === 0) return undefined;
  return ranges
    .map((range) => (range.start === range.end ? `${range.start}` : `${range.start}-${range.end}`))
    .join(",");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replace(/[\r\n\t]/gu, " ");
}
