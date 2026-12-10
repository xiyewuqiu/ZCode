#!/usr/bin/env -S pnpm exec tsx
// 当前独立版基线直接来自完整 schema，不执行上游历史迁移或跨版本只增比较。
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { sqliteStorage } from "../packages/shared/src/sqlite-storage/index.js";
import { TASKS_DATABASE_SCHEMA } from "../packages/services/src/session/tasksDatabase/schema.js";
import { SESSION_DATABASE_SCHEMA } from "../apps/zcode-cli/packages/adapters/src/storage/session-store/schema/index.js";
import { dumpSqliteSchema } from "./sqlite-schema-contract.mjs";

// package.json 从 apps/zcode-cli 目录触发该脚本；先切回仓库根再读写 schema 基线文件。
process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const update = process.argv.includes("--update");
const schemas = [
  ["packages/services/src/project-storage/schema.baseline.sql", TASKS_DATABASE_SCHEMA],
  [
    "apps/zcode-cli/packages/adapters/src/storage/session-store/schema.baseline.sql",
    SESSION_DATABASE_SCHEMA,
  ],
] as const;

for (const [path, schema] of schemas) {
  const db = new DatabaseSync(":memory:");
  try {
    await sqliteStorage.prepare(db, schema);
    const current = dumpSqliteSchema(db);
    if (update) await writeFile(path, current, "utf8");
    else if ((await readFile(path, "utf8")) !== current)
      throw new Error(
        "Schema baseline differs: " + path + "; review then run pnpm db:schema:update",
      );
    console.log("SQLite schema baseline matches: " + path);
  } finally {
    db.close();
  }
}
