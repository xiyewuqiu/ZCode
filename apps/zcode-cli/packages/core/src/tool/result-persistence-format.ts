import { dropLeadingLowSurrogate, dropTrailingHighSurrogate } from "@zcode/contracts";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@zcode/shared";
import { estimateTokens } from "../context/utils.js";

const PERSISTED_OUTPUT_OPEN_TAG = "<persisted-output>";
const PERSISTED_OUTPUT_CLOSE_TAG = "</persisted-output>";
// Artifact strategy uses resultBudget as the persistence trigger; once persisted, this independent
// preview budget controls the provider-visible <persisted-output> snippet.
const PERSISTED_OUTPUT_PREVIEW_CHARS = 2_000;

/**
 * 单条工具结果 token 预算的环境变量（Wave 0.4，docs/specs/desktop-agent-evolution.md §5）。
 * 只给运维与回归用；工具自己的 `resultBudget.maxModelTokens` 优先。
 */
export const TOOL_RESULT_MAX_TOKENS_ENV = "ZCODE_TOOL_RESULT_MAX_TOKENS";

/** 超预算拒收的错误码，随错误 context 回灌模型与日志。 */
export const TOOL_RESULT_OVER_BUDGET_CODE = "tool_result_over_budget";

export interface ToolResultTokenBudget {
  maxModelBytes: number;
  maxModelTokens?: number | undefined;
}

/** 只接受可序列化的非负安全整数；非法值必须回退到下一级预算来源，不能放开 guard。 */
export function normalizeToolResultBudgetValue(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 解析一次工具结果的 token 预算：显式值 > 环境变量 > 由字节预算推导。
 *
 * 推导沿用仓库既有的估算除数（`ESTIMATED_TOKEN_CHAR_DIVISOR`），默认阈值因此与既有字节预算同源，
 * 不再新增第二个阈值口径；`0` 表示显式关闭守卫（退回旧的截断行为）。
 */
export function resolveToolResultTokenBudgetWithSource(budget: ToolResultTokenBudget): {
  tokens: number;
  source: "tool" | "environment" | "bytes";
} {
  const explicit = normalizeToolResultBudgetValue(budget.maxModelTokens);
  if (explicit !== undefined) return { tokens: explicit, source: "tool" };

  const configuredRaw = process.env[TOOL_RESULT_MAX_TOKENS_ENV]?.trim();
  const configured = configuredRaw && /^\d+$/.test(configuredRaw)
    ? normalizeToolResultBudgetValue(Number(configuredRaw))
    : undefined;
  if (configured !== undefined) return { tokens: configured, source: "environment" };

  return {
    tokens: Math.ceil(Math.max(0, budget.maxModelBytes) / ESTIMATED_TOKEN_CHAR_DIVISOR),
    source: "bytes",
  };
}

// 修复原因（2026-12-28）：相同数值可来自显式限额或字节推导，不能按数值猜测预算来源。
export function resolveToolResultTokenBudget(budget: ToolResultTokenBudget): number {
  return resolveToolResultTokenBudgetWithSource(budget).tokens;
}

/** 结果文本的 token 估算；与上下文预估共用一个估算器，避免第二套口径。 */
export function estimateToolResultTokens(text: string): number {
  return estimateTokens(text);
}

/**
 * 超预算拒收时给模型看的正文。
 *
 * 只做三件事，越短越好：说明结果没有进入上下文、给出成本、给出收窄方式。不回显正文，也不返回
 * 「前 N 字符」——那正是要消灭的静默截断：调用方付了前缀的 token，答案通常不在里面。
 */
export function formatToolResultOverBudgetMessage(input: {
  budgetTokens: number;
  estimatedTokens: number;
  originalBytes: number;
}): string {
  return (
    `Tool result withheld: ~${formatThousands(input.estimatedTokens)}k tokens ` +
    `(${formatDecimalBytes(input.originalBytes)}) exceeds the per-result budget of ` +
    `~${formatThousands(input.budgetTokens)}k tokens. Nothing from this result was added to the context. ` +
    "Narrow the call (add path/glob/type, request files-only output, or read a specific line range) and " +
    "retry; a targeted query is cheaper than a truncated dump."
  );
}

function formatThousands(tokens: number): string {
  // 修复原因（2026-12-27）：统一保留一位小数会把 40 token 的有效预算显示成 0k，
  // 也会抹掉 40 与 41 的差别。千以内保留单个 token 的精度，千以上沿用原展示。
  const thousands = Math.max(0, tokens) / 1_000;
  return thousands < 1 ? String(thousands) : thousands.toFixed(1).replace(/\.0$/, "");
}

export interface PersistedOutputEnvelopeInput {
  content: string;
  formatBytes: (bytes: number) => string;
  originalBytes: number;
  persistedPath: string;
  previewChars: number;
}

export function formatGenericPersistedOutputContent(input: {
  content: string;
  originalBytes: number;
  persistedPath: string;
}): string {
  return formatPersistedOutputEnvelope({
    content: input.content,
    formatBytes: formatDecimalBytes,
    originalBytes: input.originalBytes,
    persistedPath: input.persistedPath,
    previewChars: PERSISTED_OUTPUT_PREVIEW_CHARS,
  });
}

/** 紧凑写法：大小按 1024 进位、最多一位小数（如 `11.7KB`），预览前 2000 字符。 */
export function formatCompactPersistedOutputContent(input: {
  content: string;
  originalBytes: number;
  persistedPath: string;
}): string {
  return formatPersistedOutputEnvelope({
    content: input.content,
    formatBytes: formatCompactByteSize,
    originalBytes: input.originalBytes,
    persistedPath: input.persistedPath,
    previewChars: PERSISTED_OUTPUT_PREVIEW_CHARS,
  });
}

export function formatPersistedOutputEnvelope(input: PersistedOutputEnvelopeInput): string {
  const preview = previewFirstChars(input.content, input.previewChars);
  return [
    PERSISTED_OUTPUT_OPEN_TAG,
    `Output too large (${input.formatBytes(input.originalBytes)}). Full output saved to: ${input.persistedPath}`,
    "",
    `Preview (first ${input.formatBytes(input.previewChars)}):`,
    preview.preview,
    preview.hasMore ? "..." : undefined,
    PERSISTED_OUTPUT_CLOSE_TAG,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

const MIDDLE_TRUNCATION_MAX_CHARS = 10_000;
const MIDDLE_TRUNCATION_SLACK_CHARS = 1_024;
const MIDDLE_TRUNCATION_MARKER_PATTERN = /\n\n\.\.\. \[(\d+) characters truncated\] \.\.\.\n\n/g;

/**
 * 模型可见的错误文本：不超过上限加余量时原样返回；否则保留头尾各一半，中间换成截断说明。
 * 被截掉的部分里如果已有截断说明，按它记录的原字符数累计，数字反映原文长度。
 */
export function truncateMiddleForModel(text: string): string {
  const maxChars = MIDDLE_TRUNCATION_MAX_CHARS;
  if (text.length <= maxChars + MIDDLE_TRUNCATION_SLACK_CHARS) return text;
  const headChars = Math.floor(maxChars / 2);
  const tailChars = maxChars - headChars;
  const head = dropTrailingHighSurrogate(text.slice(0, headChars));
  const tail = dropLeadingLowSurrogate(text.slice(text.length - tailChars));
  let truncatedChars = text.length - head.length - tail.length;
  for (const match of text
    .slice(headChars, text.length - tailChars)
    .matchAll(MIDDLE_TRUNCATION_MARKER_PATTERN)) {
    const recorded = match[1]!.length <= 15 ? Number(match[1]) : Number.NaN;
    if (Number.isSafeInteger(recorded) && recorded >= match[0].length) {
      truncatedChars += recorded - match[0].length;
    }
  }
  return `${head}\n\n... [${truncatedChars} characters truncated] ...\n\n${tail}`;
}

export function isPersistedOutputContent(content: string): boolean {
  return (
    content.startsWith(PERSISTED_OUTPUT_OPEN_TAG) && content.includes(PERSISTED_OUTPUT_CLOSE_TAG)
  );
}

function previewFirstChars(
  content: string,
  maxChars: number,
): { preview: string; hasMore: boolean } {
  if (content.length <= maxChars) return { preview: content, hasMore: false };

  const newlineIndex = content.slice(0, maxChars).lastIndexOf("\n");
  const endIndex = newlineIndex > maxChars * 0.5 ? newlineIndex : maxChars;
  return {
    preview: content.slice(0, endIndex),
    hasMore: true,
  };
}

function formatDecimalBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  if (bytes < 1_000_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes / 1_000_000_000)} GB`;
}

function formatCompactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 bytes";
  const kb = bytes / 1024;
  if (kb < 1) return `${bytes} bytes`;
  if (kb < 1024) return `${trimSingleDecimal(kb)}KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${trimSingleDecimal(mb)}MB`;
  return `${trimSingleDecimal(mb / 1024)}GB`;
}

function trimSingleDecimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}
