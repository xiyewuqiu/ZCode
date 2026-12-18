/**
 * 真实会话的历史记录加载测量。
 *
 * 目的：回答「历史记录要不要分页加载」这个问题，用真实数据而不是估计。
 * 数据来自本机 CLI 会话库（~/.zcode/cli/db/db.sqlite），取消息数最多的会话。
 *
 * 为什么必须测而不是推理：用户报告「历史记录卡」，但从代码看 ConversationTimeline
 * 已经用 @tanstack/react-virtual 虚拟化，getConversationRowsPartition 也有 WeakMap 缓存。
 * 那就得看数据本身有多重——如果 920 条消息只要 33ms 载入，卡顿就不可能来自这里。
 */
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(`${process.env.USERPROFILE}/.zcode/cli/db/db.sqlite`, {
  readOnly: true,
});

const target = db
  .prepare("SELECT session_id, count(*) c FROM message GROUP BY session_id ORDER BY c DESC LIMIT 1")
  .get();

console.log(`目标会话: ${target.session_id}`);
console.log(`消息数: ${target.c}`);

const time = (label, fn) => {
  const start = performance.now();
  const value = fn();
  const ms = performance.now() - start;
  console.log(`  ${label.padEnd(30)} ${ms.toFixed(1).padStart(8)} ms`);
  return { ms, value };
};

console.log("\n=== 首屏：一次性加载全部历史 ===");
const messages = time("读 message 全量", () =>
  db.prepare("SELECT id, data, sequence FROM message WHERE session_id=? ORDER BY sequence").all(target.session_id),
);
const parts = time("读 part 全量", () =>
  db.prepare("SELECT message_id, data, sequence FROM part WHERE session_id=? ORDER BY sequence").all(target.session_id),
);
const parsedParts = time("JSON.parse 全部 part", () =>
  parts.value.map((part) => {
    try {
      return JSON.parse(part.data);
    } catch {
      return null;
    }
  }),
);

const firstScreenTotal = messages.ms + parts.ms + parsedParts.ms;
console.log(`  ${"合计".padEnd(30)} ${firstScreenTotal.toFixed(1).padStart(8)} ms`);

const bytes =
  messages.value.reduce((sum, row) => sum + row.data.length, 0) +
  parts.value.reduce((sum, row) => sum + row.data.length, 0);
console.log(`  数据总量: ${(bytes / 1024 / 1024).toFixed(2)} MB`);

console.log("\n=== 滚动：可见行渲染成本近似（投影 + 行内文本）===");
// 虚拟列表只渲染可见的十几行，所以这里估的是「每行投影一次」的成本。
const perPartNodes = parsedParts.value.reduce((sum, part) => sum + countNodes(part), 0);
console.log(`  part 节点总数: ${perPartNodes}`);
const renderSample = time("投影全部 part 为可渲染节点", () =>
  parsedParts.value.map((part) => projectNode(part)),
);
console.log(`  平均每 part: ${(renderSample.ms / parsedParts.value.length).toFixed(3)} ms`);
// 视口按 15 行估算（虚拟列表典型值）
console.log(`  视口 15 行估算: ${((renderSample.ms / parsedParts.value.length) * 15).toFixed(1)} ms`);

console.log("\n=== 结论 ===");
const VERDICT_THRESHOLD_MS = 200;
if (firstScreenTotal < VERDICT_THRESHOLD_MS) {
  console.log(
    `首屏 ${firstScreenTotal.toFixed(0)}ms < ${VERDICT_THRESHOLD_MS}ms 阈值：` +
      `历史记录加载不是卡顿来源，不需要分页。`,
  );
} else {
  console.log(
    `首屏 ${firstScreenTotal.toFixed(0)}ms ≥ ${VERDICT_THRESHOLD_MS}ms：` +
      `值得考虑分页或首屏只加载最近 N 轮。`,
  );
}

/** 粗略统计一条 part 展开后有多个可渲染节点。 */
function countNodes(value) {
  if (value === null || typeof value !== "object") return 1;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countNodes(item), 0);
  let count = 1;
  for (const child of Object.values(value)) count += countNodes(child);
  return count;
}

/** 模拟把一条 part 投影成渲染节点（只做浅层结构，不含 React 开销）。 */
function projectNode(part) {
  if (!part) return null;
  const type = part.type ?? part.kind ?? "unknown";
  const text = typeof part.text === "string" ? part.text : "";
  return { type, length: text.length, keys: Object.keys(part).length };
}
