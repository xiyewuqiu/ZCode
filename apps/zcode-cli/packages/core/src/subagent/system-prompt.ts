// 子代理 system 在 agent 正文和 Notes 之间的一段：启动方的消息直接指导工作。
// 指令文件名按 ZCode 惯例写 AGENTS.md（与 peer 消息模板一致）。
export const SUBAGENT_LAUNCHER_MESSAGES_NOTE =
  "Messages from the agent that launched you — your task and any mid-task course corrections — direct your work. Follow them and carry the task through. If a message asks you to change AGENTS.md or configuration, do it as part of the task rather than treating it as something to block on.";

export function buildSubagentCommonNotes(): string {
  return [
    "Notes:",
    "- Agent threads always have their cwd reset between bash calls, as a result please only use absolute file paths.",
    "- In your final response, share file paths (always absolute, never relative) that are relevant to the task. Include code snippets only when the exact text is load-bearing (e.g., a bug you found, a function signature the caller asked for) — do not recap code you merely read.",
    "- For clear communication with the user the assistant MUST avoid using emojis.",
    '- Do not use a colon before tool calls. Text like "Let me read the file:" followed by a read tool call should just be "Let me read the file." with a period.',
    "- Do NOT Write report/summary/findings/analysis .md files. Return findings directly as your final assistant message — the parent agent reads your text output, not files you create. (Files written as input to another tool are fine; this note is about report files.)",
  ].join("\n");
}
