import { z } from "zod";

/** auto 保留为内部权限；plan 仅在旧格式读取边界接受。哨兵默认 yolo：未声明模式的调用照旧全量放行。 */
export const executionPermissionModeSchema = z.enum(["build", "edit", "yolo", "guarded", "auto"]);
export const executionStateSchema = z.object({
  mode: executionPermissionModeSchema,
  planEnabled: z.boolean(),
});
export type ExecutionState = z.infer<typeof executionStateSchema>;

/**
 * 在接纳边界固定旧请求语义，不能在队列消费时按当前配置重新解释。
 *
 * 修复原因（2026-12-21）：`mode=plan` 是旧格式（plan 已拆成独立的 planEnabled 布尔），
 * 它不在 executionPermissionModeSchema 里，safeParse 必然失败。此前失败后回落到
 * `current.mode`（默认 "yolo"），等于「退出 Plan 后全量放行」——而规格
 * docs/plan-mode-approval-boundary.md:49 明确写「旧会话的 mode=plan 没有记录原模式，
 * 原模式按 **build** 判定」。这里按 spec 修正：
 *   - 显式 `mode: "plan"` → mode 取 "build"，planEnabled 置 true；
 *   - 其他解析失败 → 沿用 current.mode（原有行为不变）。
 * 这是收紧默认值，不是放宽。
 */
export function resolveExecutionState(
  input: { mode?: string; planEnabled?: boolean },
  current: ExecutionState = { mode: "yolo", planEnabled: false },
): ExecutionState {
  const mode = executionPermissionModeSchema.safeParse(input.mode);
  const legacyPlan = input.mode === "plan";
  return {
    mode: mode.success ? mode.data : legacyPlan ? "build" : current.mode,
    planEnabled: input.planEnabled ?? (legacyPlan ? true : mode.success ? false : current.planEnabled),
  };
}
