import {
  applyConversationDeltas,
  type AssistantTextRow,
  type ConversationDelta,
  type ConversationRow,
  type RowActions,
  type TurnHeaderRow,
} from "@zcode/shared/zcode-protocol-v4";
import { availabilityContextOf, computeAvailability } from "../projection-state.js";
import type { ProjectionContext } from "./context.js";

type CommandActionsContext = Pick<
  ProjectionContext,
  | "currentEditableEntityId"
  | "editTargetByEntityId"
  | "entityIdByRowId"
  | "messageIdByRowId"
  | "snapshot"
  | "turnHeaderRowIdByTurnId"
>;

type RowActionEntry = readonly [key: keyof RowActions, value: RowActions[keyof RowActions]];
/** 一个 action 开启时写入的键值（按写入顺序）；关闭时这些键全部删除。 */
type RowActionGroup = readonly RowActionEntry[];
/** 一种行的全部 action 分组，与 nextRowActions 的开关参数按位置对应。 */
type RowActionGroups = readonly [RowActionGroup] | readonly [RowActionGroup, RowActionGroup];

// 每种行的 action 只在这里定义：快速判等和慢路径写入读同一份分组，两者不会不一致。分组与组内键的
// 顺序就是写入顺序，决定 actions 的 JSON 键序，调整顺序会改变线上输出。
const TURN_HEADER_ACTION_GROUPS: RowActionGroups = [[["canRewindFiles", true]]];
const USER_INPUT_ACTION_GROUPS: RowActionGroups = [
  [
    ["canEdit", true],
    ["editDisposition", "rewind"],
  ],
];
/** 开关顺序：canRetry、canFork。 */
const ASSISTANT_TEXT_ACTION_GROUPS: RowActionGroups = [[["canRetry", true]], [["canFork", true]]];
const ROW_ACTIONS_UNCHANGED = Symbol("rowActionsUnchanged");

/**
 * 按分组开关算出一行的新 actions；不变时返回 ROW_ACTIONS_UNCHANGED。
 *
 * 先做快速判等，只在能证明结果不变时直接返回（不分配对象）：
 * - 原来没有 actions：所有分组都关闭（慢路径得到空对象，归一为 undefined）。
 * - 原来有 actions：至少一个分组开启（结果非空），开启分组的键已存在且值相同（赋同值不改变键序），
 *   关闭分组的键不存在（delete 不改变对象）。
 * 其余情况（例如要删掉一个键，或原对象带空值键）走慢路径：与原实现相同的展开、按组 set/delete、
 * 空对象归一与 JSON 比较。
 */
function nextRowActions(
  actions: RowActions | undefined,
  groups: RowActionGroups,
  firstOn: boolean,
  secondOn = false,
): RowActions | undefined | typeof ROW_ACTIONS_UNCHANGED {
  // 只有一个分组时忽略 secondOn，避免多传的开关影响判等。
  const anyOn = firstOn || (groups.length > 1 && secondOn);
  if (actions === undefined) {
    if (!anyOn) return ROW_ACTIONS_UNCHANGED;
  } else if (anyOn && groupsAlreadyApplied(actions, groups, firstOn, secondOn)) {
    return ROW_ACTIONS_UNCHANGED;
  }
  const next: Record<string, unknown> = { ...actions };
  for (let index = 0; index < groups.length; index += 1) {
    const on = index === 0 ? firstOn : secondOn;
    for (const [key, value] of groups[index]!) {
      if (on) next[key] = value;
      else delete next[key];
    }
  }
  const result = Object.keys(next).length > 0 ? (next as RowActions) : undefined;
  return JSON.stringify(result) === JSON.stringify(actions) ? ROW_ACTIONS_UNCHANGED : result;
}

function groupsAlreadyApplied(
  actions: RowActions,
  groups: RowActionGroups,
  firstOn: boolean,
  secondOn: boolean,
): boolean {
  for (let index = 0; index < groups.length; index += 1) {
    const on = index === 0 ? firstOn : secondOn;
    for (const [key, value] of groups[index]!) {
      if (
        on ? !Object.hasOwn(actions, key) || actions[key] !== value : Object.hasOwn(actions, key)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 基于本事件归约后的 prospective rows 原子生成行 actions 与 session availability。
 * action=true 必须蕴含命令层同 revision 下能解析出持久 message target；最新目标
 * 改变时同时 upsert 旧、新两行，客户端不需要按数组位置补推断。
 *
 * fork / 文件撤销的 session 锁（compact、active work、pending interaction）只写进
 * availability，不写进 canFork / canRewindFiles。性能问题根因：锁写在行上时，每轮开始/结束、
 * compact 开始/结束都要给全部历史行各发一条 row.upserted，长会话（8100 行）单次归约
 * 150–330ms，并超过订阅缓冲上限退化为 snapshot 重发（02-projection「会话锁与行级资格」）。
 *
 * 函数名沿用只产出行 actions 时的旧名。现在它也产出 availability；暂不改名，避免牵动
 * product-projection-streaming-actions.test.ts 里按方法名观察物化的回归断言。
 *
 * 性能问题根因：整窗物化每个事件都为全部行建 rowId Map、再从头扫一遍找本轮用户行，并对每行
 * 展开 actions、做两次 JSON.stringify 比较；Node 合成回放 10800 行、运行中时单次约 4.6ms
 * （02-projection）。现在一遍正向扫描收集 turnHeader、每轮最新 assistant 和 retry 所需的本轮
 * 首条 realUser 行；逐行由 nextRowActions 先证明不变，证明不了才走原来的展开 + JSON 比较，
 * 所以输出与原实现逐字节一致。
 */
export function materializeCommandRowActions(ctx: CommandActionsContext, reduced: ConversationDelta[]): ConversationDelta[] {
  const prospective = applyConversationDeltas(ctx.snapshot, reduced);
  const rows = prospective.rows.window;
  const availabilityContext = availabilityContextOf(prospective);
  const compactActive = availabilityContext.compacting;
  const completionBlockingActive = availabilityContext.activeWorkCount > 0;
  let latestEditable: ConversationRow | undefined;
  let latestAssistant: AssistantTextRow | undefined;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (
      !latestEditable &&
      !compactActive &&
      row.kind === "userInput" &&
      row.origin === "realUser"
    ) {
      latestEditable = row;
    }
    if (!latestAssistant && row.kind === "assistantText") {
      latestAssistant = row;
    }
    if (latestEditable && latestAssistant) break;
  }
  // retry 的前置条件不依赖下面的正向扫描。满足时，正向扫描顺带找本轮第一条 realUser 行：
  // 与原来的 rows.find 同一顺序、同一条件，结果相同，省掉一次全窗扫描。
  const retryCandidate =
    !completionBlockingActive &&
    latestAssistant?.state === "complete" &&
    ctx.messageIdByRowId.has(latestAssistant.rowId)
      ? latestAssistant
      : undefined;
  const retryTurnId = retryCandidate?.turnId;
  // header 只经 turnHeaderRowIdByTurnId 按 rowId 查，原来的全行 Map 只用到这一种行。
  const headerByRowId = new Map<number, TurnHeaderRow>();
  const latestAssistantRowIdByTurn = new Map<string, number>();
  let canonicalUserRow: ConversationRow | undefined;
  for (const row of rows) {
    if (row.kind === "turnHeader") {
      headerByRowId.set(row.rowId, row);
      continue;
    }
    if (row.kind === "userInput") {
      if (
        canonicalUserRow === undefined &&
        row.turnId === retryTurnId &&
        row.origin === "realUser"
      ) {
        canonicalUserRow = row;
      }
      continue;
    }
    if (row.kind !== "assistantText") continue;
    const current = latestAssistantRowIdByTurn.get(row.turnId);
    if (current === undefined || row.rowId > current) {
      latestAssistantRowIdByTurn.set(row.turnId, row.rowId);
    }
  }
  const headerOfTurn = (turnId: string): TurnHeaderRow | undefined => {
    const headerId = ctx.turnHeaderRowIdByTurnId.get(turnId);
    return headerId === undefined ? undefined : headerByRowId.get(headerId);
  };
  // 旧逻辑只按“最新完整 assistant”挑 retry，background result 的
  // synthetic turn 因此会错误获得入口；若只在 find 条件里过滤 synthetic，又会跳过
  // 最新 background assistant，让更早真实用户轮的 retry 复活。这里必须先锁定全时间线
  // 最新 assistant，再校验同轮 realUser canonical cause，保证普通 retry 不跨轮回退。
  const latestRetryable = (() => {
    if (!retryCandidate) return undefined;
    const header = headerOfTurn(retryCandidate.turnId);
    if (header === undefined || header.state === "running") return undefined;
    const canonicalUserEntityId = canonicalUserRow
      ? ctx.entityIdByRowId.get(canonicalUserRow.rowId)
      : undefined;
    if (!canonicalUserEntityId || !ctx.editTargetByEntityId.has(canonicalUserEntityId)) {
      return undefined;
    }
    return retryCandidate;
  })();
  const latestEditableEntityId =
    latestEditable === undefined
      ? null
      : (ctx.entityIdByRowId.get(latestEditable.rowId) ?? null);
  // edit action 与命令 resolver 必须共用 canonical target authority。过去 drain 分支只
  // 登记 messageId，UI 因而显示 Edit，但提交必被 resolver 以 actionUnavailable 拒绝。
  const latestEditableRowId =
    latestEditable &&
    latestEditableEntityId &&
    ctx.messageIdByRowId.has(latestEditable.rowId) &&
    ctx.editTargetByEntityId.has(latestEditableEntityId)
      ? latestEditable.rowId
      : null;
  // entity target 历史表会保留旧记录；仅撤销 row action 不足以阻止
  // entityId 直查绕过 latest-only 语义。当前可编辑 authority 与 actions 在同一次
  // materialization 中更新，resolver 不再遍历 rows，也不把 rowId 当 canonical key。
  ctx.currentEditableEntityId = latestEditableRowId === null ? null : latestEditableEntityId;
  const latestRetryableRowId = latestRetryable?.rowId ?? null;
  const deltas: ConversationDelta[] = [];

  for (const row of rows) {
    let nextActions: RowActions | undefined | typeof ROW_ACTIONS_UNCHANGED;
    if (row.kind === "turnHeader") {
      nextActions = nextRowActions(
        row.actions,
        TURN_HEADER_ACTION_GROUPS,
        row.state !== "running" && row.fileChanges?.state === "active",
      );
    } else if (row.kind === "userInput") {
      nextActions = nextRowActions(
        row.actions,
        USER_INPUT_ACTION_GROUPS,
        row.rowId === latestEditableRowId,
      );
    } else if (row.kind === "assistantText") {
      const header = headerOfTurn(row.turnId);
      const canFork =
        row.state === "complete" &&
        header?.state === "completedSuccess" &&
        latestAssistantRowIdByTurn.get(row.turnId) === row.rowId &&
        ctx.messageIdByRowId.has(row.rowId);
      nextActions = nextRowActions(
        row.actions,
        ASSISTANT_TEXT_ACTION_GROUPS,
        row.rowId === latestRetryableRowId,
        canFork,
      );
    } else {
      continue;
    }
    if (nextActions === ROW_ACTIONS_UNCHANGED) continue;
    const nextRow: ConversationRow = { ...row, actions: nextActions };
    if (!nextActions) delete nextRow.actions;
    deltas.push({ op: "row.upserted", row: nextRow });
  }
  const availability = computeAvailability(availabilityContext);
  if (JSON.stringify(availability) !== JSON.stringify(prospective.availability)) {
    deltas.push({ op: "state.updated", patch: { availability } });
  }
  return deltas;
}
