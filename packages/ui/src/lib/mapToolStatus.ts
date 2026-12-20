/**
 * mapToolStatus — 将 ChatToolCall.status 映射到 ai-elements Tool 组件期望的 ToolPart["state"]
 *
 * 原因：ai-elements 的 Tool 组件使用 ai-sdk 的 ToolUIPart/DynamicToolUIPart 状态枚举，
 * 而我们的 ZCode Agent 层使用自定义状态字符串。此映射桥接两者。
 */
import type { ToolPart } from "../components/ai-elements/tool.js";

const statusMap: Record<string, ToolPart["state"]> = {
  pending: "input-streaming",
  in_progress: "input-available",
  completed: "output-available",
  failed: "output-error",
  stopped: "output-error",
  denied: "output-denied", // todo ZCode schema 定义里没这个字段
  // 修复原因（2026-12-20）：v4 把 `pendingApproval` 适配成旧词表里没有的 `awaiting_approval`
  // （v4/toolCallRowAdapter.ts:18），此前靠 `?? "input-streaming"` 隐式兜底。
  // 这里显式写死同一个值：视觉仍是等待态（工具卡在等待，参数已定稿），
  // 文案则由 getCompactToolCallStatusMessageId 的 rawStatus 分支覆盖成「等待批准」
  // （shared/src/tool-call-summary.ts:205）。值不变，只是把隐式回落变成显式声明，
  // 免得以后有人改默认分支时连带改掉审批等待的视觉。
  awaiting_approval: "input-streaming",
};

export function mapToolStatus(status: string): ToolPart["state"] {
  return statusMap[status] ?? "input-streaming";
}
