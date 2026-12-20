/**
 * 修复原因（2026-12-20）：整文件已失效，因被测模块被删除而永久无法加载。
 *
 * 本用例验证 CLI session-store 历史 SQL 迁移 `0021-official-glm-selection`：
 * 它把官方选择里的 `glm-5.3-flash` 规范化成 `GLM-5.3-Flash`。
 * 提交 1c19fb6f「refactor(db): replace upstream migration chains with a single baseline
 * schema」删除了整条迁移链 —— `src/storage/session-store/migrations.ts`、
 * `migrations/0020-provider-model-selection.ts`、`migrations/0021-official-glm-selection.ts`
 * 与 `0022-backfilled-session-reasoning.ts` 全部移除，改为
 * `src/storage/session-store/schema.baseline.sql` 单事务建表 + schema 身份/结构校验。
 *
 * 直接证据：
 * - `apps/zcode-cli/packages/adapters/src/storage/session-store/migrations/` 目录已不存在；
 * - `schema.baseline.sql` 中不含 `GLM-5.3-Flash` / `glm-5.3-flash` 任何规范化逻辑（grep 计数 0）；
 * - `<adapters>/dist/.../migrations/0021-*.js` 只是裁剪前遗留的旧构建产物，仓库源码已无。
 *
 * 因此本文件的顶层 import 会 ENOENT，`vitest tests` 直接判为未收集/加载失败。
 * 规范化能力本身仍有活代码：`packages/shared/src/official-glm-model-id.ts` 的
 * `normalizeOfficialGlmModelId`（subagent 选型在用），但那是通用的模型 ID 规范化，
 * 不是这条一次性 DB 迁移。保留文件与用例正文作为历史记录，整体 skip；
 * 不要删掉它，也不要把它改成「断言迁移不存在」——那没有回归价值。
 * 若未来重新引入迁移链，应新写 spec 与用例，不要直接取消此 skip。
 *
 * 实现细节：`it.skip` 只跳过用例体，不能阻止 ESM 顶层 import 在收集阶段求值，
 * 所以这里把静态 import 改成用例体内的动态 import（用变量拼接 specifier，
 * 也避免任何类型检查工具静态解析到不存在的模块）。skip 状态下该行永不执行。
 */
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

// 用变量存模块路径：既让 TS/预处理器不去静态解析已删除的文件，也保留原始调用意图。
const MIGRATION_MODULE_SPECIFIER =
  "../src/storage/session-store/migrations/0021-official-glm-selection.js";

it.skip("只规范化当前官方选择，旧字段、未知/自定义身份、坏 JSON 均不动，重复执行幂等", async () => {
  const { OFFICIAL_GLM_SELECTION_MIGRATION_SQL } = (await import(MIGRATION_MODULE_SPECIFIER)) as {
    OFFICIAL_GLM_SELECTION_MIGRATION_SQL: string;
  };
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE session_entry(id TEXT, type TEXT, data TEXT)");
    const insert = db.prepare("INSERT INTO session_entry VALUES(?,?,?)");
    for (const [id, providerId, modelId] of [
      ["official", "account:zai-start-plan", "glm-5.3-flash"],
      ["custom", "my-provider", "glm-5.3-flash"],
      ["unknown", "account:zai-start-plan", "glm-future"],
      ["ticket", "account:zai-off-peak", "glm-5.3-flash"],
    ])
      insert.run(
        id,
        "runtime/model_selection",
        JSON.stringify({ modelId, modelSelection: { providerId, modelId } }),
      );
    insert.run("bad", "runtime/model_selection", "{");
    insert.run(
      "other",
      "other",
      JSON.stringify({
        modelSelection: { providerId: "account:zai-start-plan", modelId: "glm-5.3-flash" },
      }),
    );
    const before = db.prepare("SELECT * FROM session_entry").all();
    db.exec(OFFICIAL_GLM_SELECTION_MIGRATION_SQL);
    const after = db.prepare("SELECT * FROM session_entry").all();
    expect(JSON.parse(String(after[0]!.data))).toEqual({
      modelId: "glm-5.3-flash",
      modelSelection: { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" },
    });
    expect(after.slice(1)).toEqual(before.slice(1));
    db.exec(OFFICIAL_GLM_SELECTION_MIGRATION_SQL);
    expect(db.prepare("SELECT * FROM session_entry").all()).toEqual(after);
  } finally {
    db.close();
  }
});
