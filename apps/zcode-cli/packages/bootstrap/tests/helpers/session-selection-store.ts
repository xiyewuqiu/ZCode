import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteSessionStore } from "@zcode/adapters/storage";

/** 当前基线的独立临时会话库，不接管或转换旧数据。 */
export async function createSelectionStoreFixture() {
  const root = await mkdtemp(join(tmpdir(), "app-session-selection-"));
  const dbPath = join(root, "sessions.sqlite");
  const store = await createSqliteSessionStore({ dbPath });
  return {
    store,
    async dispose() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
