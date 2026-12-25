import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

/**
 * Wave 1.3（docs/specs/subagent-await-members.md）：一次调用等 N 个后台成员到达终态。
 * 事实源只有 RuntimeTaskRegistry；这里只有工具契约。
 */
export const AWAIT_MEMBERS_TOOL_NAME = "await_members";

/** 单次调用最多等待的成员数。再多就是编排设计问题，不是等待问题。 */
export const AWAIT_MEMBERS_MAX_MEMBERS = 32;
/** 与 TaskOutput 对齐的挂钟预算：默认 30s，下限 100ms（不允许 0 预算的伪等待），上限 10min。 */
export const AWAIT_MEMBERS_DEFAULT_TIMEOUT_MS = 30_000;
export const AWAIT_MEMBERS_MIN_TIMEOUT_MS = 100;
export const AWAIT_MEMBERS_MAX_TIMEOUT_MS = 600_000;

/** 成员状态闭集：registry 的真实状态（SubagentTaskStatus）+ unknown（本 runtime 没有这个 id）。 */
export const AWAIT_MEMBERS_STATUSES = [
  "running",
  "completed",
  "failed",
  "cancelled",
  "killed",
  "stopped",
  "lost",
  "unknown",
] as const;

export const AWAIT_MEMBERS_PROVIDER_DESCRIPTION = `Waits for background members (subagents launched with Agent, background Bash commands) by task ID.
- One call waits for N members at once; it returns when every member is terminal or the shared timeout expires.
- \`members\`: task IDs, deduplicated, at most ${AWAIT_MEMBERS_MAX_MEMBERS} per call. An ID comes from the Agent tool result (\`backgroundTaskId\` / \`agentId\`) or from a background Bash result. Unknown IDs are reported as \`status: "unknown"\` — they are never guessed and never start a task.
- \`timeoutMs\`: shared wall-clock budget for the whole call (default ${AWAIT_MEMBERS_DEFAULT_TIMEOUT_MS}, max ${AWAIT_MEMBERS_MAX_TIMEOUT_MS}).
- \`mode: "wait"\` (default) returns when all members are terminal or the budget runs out; \`timedOut: true\` means some members are still \`running\` and their entries carry the latest status.
- \`mode: "background"\` returns immediately with \`accepted: true\`; the existing task-notification channel reports each completion, so do not poll.
- A member that is \`running\` with \`parked: true\` is waiting on its own background work — it is not stuck.
- Use this only when the current turn must hand over a result, or when the user explicitly asks you to wait. A main session normally ends its turn and lets the completion notification wake it.`;

export const AwaitMembersInputSchema = z
  .object({
    members: z
      .array(z.string().min(1))
      .min(1)
      .max(AWAIT_MEMBERS_MAX_MEMBERS)
      .describe(
        `Task IDs to wait for (deduplicated, at most ${AWAIT_MEMBERS_MAX_MEMBERS}). Use the full ID returned when the member started; unknown IDs are reported, not created.`,
      ),
    timeoutMs: z
      .number()
      .int()
      .min(AWAIT_MEMBERS_MIN_TIMEOUT_MS)
      .max(AWAIT_MEMBERS_MAX_TIMEOUT_MS)
      .default(AWAIT_MEMBERS_DEFAULT_TIMEOUT_MS)
      .describe("Shared wall-clock budget for the whole call, in milliseconds"),
    mode: z
      .enum(["wait", "background"])
      .default("wait")
      .describe(
        'wait (default) blocks until every member is terminal or the timeout expires; background returns immediately and relies on the task-notification channel',
      ),
  })
  .strict();

export type AwaitMembersInput = z.infer<typeof AwaitMembersInputSchema>;

export const AwaitMembersInputJsonSchema = toToolJsonSchema(AwaitMembersInputSchema);

export const AwaitMembersMemberStatusSchema = z.enum(AWAIT_MEMBERS_STATUSES);

export type AwaitMembersMemberStatus = z.infer<typeof AwaitMembersMemberStatusSchema>;

export const AwaitMembersMemberSchema = z
  .object({
    member: z.string(),
    status: AwaitMembersMemberStatusSchema,
    /** registry 的 description；成员没有描述时省略。 */
    title: z.string().optional(),
    /** 终态结果的一行摘要（有上限）；没有结果时省略。 */
    summary: z.string().optional(),
    outputFile: z.string().optional(),
    /** 失败原因（有上限）。 */
    error: z.string().optional(),
    /** 非终态且 parked：在等自己的后台工作，不是卡住。 */
    parked: z.boolean().optional(),
  })
  .strict();

export type AwaitMembersMember = z.infer<typeof AwaitMembersMemberSchema>;

export const AwaitMembersResultSchema = z
  .object({
    mode: z.enum(["wait", "background"]),
    /** background 恒为 true（已交给完成通知通道）；wait 恒为 false。 */
    accepted: z.boolean(),
    /** 仅 wait：有成员在预算内没到终态。 */
    timedOut: z.boolean(),
    members: z.array(AwaitMembersMemberSchema),
    /** 可操作提示：未知 id、超时、空 members。 */
    message: z.string().optional(),
  })
  .strict();

export type AwaitMembersResult = z.infer<typeof AwaitMembersResultSchema>;

export const AwaitMembersResultJsonSchema = toToolJsonSchema(AwaitMembersResultSchema);
