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
 * `mode=plan` 是旧格式（plan 早已拆成独立的 planEnabled 布尔），它不在
 * executionPermissionModeSchema 里，safeParse 必然失败。两种场景都传 `mode: "plan"`，
 * 但语义完全不同，必须分开处理：
 *
 *   A. **旧格式读入**（冷恢复、从持久化/历史载荷解析）：规格
 *      docs/plan-mode-approval-boundary.md:49 要求「旧会话的 mode=plan 没有记录原模式，
 *      原模式按 **build** 判定」。调用方传 `legacyRead: true`。
 *
 *   B. **实时切换**（`/mode plan`、Shift+Tab、EnterPlanMode）：用户只是进入只读规划态，
 *      退出后应回到他原来的模式。若这里也落 build，等于把 yolo/guarded/edit 的用户
 *      悄悄降权（2026-12-21 修这个 bug 时一开始就是这么写错的，被
 *      runtime-config-plan-mode.test.ts 的 it.each(["build","edit","guarded","yolo"]) 抓住）。
 *      此时沿用 `current.mode`。
 *
 * 缺省按 B 处理（实时切换优先）：误判成 B 的后果是「保留用户原权限」，
 * 误判成 A 的后果是「把用户降权」。默认取代价更小的那一侧。
 */
export function resolveExecutionState(
  input: { mode?: string; planEnabled?: boolean },
  current: ExecutionState = { mode: "yolo", planEnabled: false },
  options: { legacyRead?: boolean } = {},
): ExecutionState {
  const mode = executionPermissionModeSchema.safeParse(input.mode);
  const legacyPlan = input.mode === "plan";
  const modeFallback = legacyPlan && options.legacyRead === true ? "build" : current.mode;
  return {
    mode: mode.success ? mode.data : modeFallback,
    planEnabled: input.planEnabled ?? (legacyPlan ? true : mode.success ? false : current.planEnabled),
  };
}
