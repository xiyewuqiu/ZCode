import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { INDEX_SETTINGS_FILE, readIndexSettings, resolveWorkspaceIndexKey } from "@zcode/context-engine";
import { ZCODE_CONTEXT_INDEX_ROOT_ENV } from "@zcode/shared/node";
import type { ContextStatusSnapshot } from "@zcode/shared";
import { createContextService, type ContextService } from "../src/context/contextService.js";

/**
 * Host 侧「索引默认关闭 + 按工作区显式启用」（v3 M4）。
 *
 * 锁住四条产品规则：
 * 1. 读状态（getStatus / listIndexStatuses）绝不建库，只带 `indexEnabled: false`；
 * 2. enableIndex 是唯一建库入口：开关落盘后立即开始构建，状态翻成 building/ready；
 * 3. disableIndex 取消构建、停止监听，但**保留**磁盘索引库；
 * 4. deleteIndex 连开关条目一起摘掉，避免「库没了还显示已启用」。
 */

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const originalIndexRoot = process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV];

afterEach(async () => {
  if (originalIndexRoot === undefined) delete process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV];
  else process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV] = originalIndexRoot;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function waitForStatus(
  read: () => Promise<ContextStatusSnapshot>,
  predicate: (status: ContextStatusSnapshot) => boolean,
  timeoutMs = 60_000,
): Promise<ContextStatusSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    last = await read();
  }
  return last;
}

describe("ContextService 索引开关（默认关闭）", () => {
  it("读状态不建库；启用后构建并翻状态；关闭保留索引库；删除摘掉开关", async () => {
    const indexRoot = await makeTempDir("zcode-svc-idx-root-");
    const workspace = await makeTempDir("zcode-svc-idx-ws-");
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(
      join(workspace, "src", "alpha.ts"),
      "export function alphaSvcMarker(): string {\n  return 'alpha';\n}\n",
      "utf-8",
    );

    // 索引根必须由环境变量注入，绝不打到开发机真实的 ~/.zcode/v2/context-index。
    process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV] = indexRoot;
    const workspaceDir = join(indexRoot, resolveWorkspaceIndexKey(workspace));
    const dbPath = join(workspaceDir, "context-v2.sqlite");

    const service: ContextService = createContextService();
    try {
      // 1) 默认关闭：读状态零副作用，不创建索引目录。
      const initial = await service.getStatus(workspace);
      expect(initial.indexEnabled).toBe(false);
      const listed = await service.listIndexStatuses([workspace]);
      expect(listed[0]?.indexEnabled).toBe(false);
      expect(existsSync(dbPath)).toBe(false);
      expect(existsSync(workspaceDir)).toBe(false);

      // 2) 显式启用：唯一建库入口，返回的开关立刻为 true，随后收敛到 ready。
      expect(typeof service.enableIndex).toBe("function");
      const enabled = await service.enableIndex!(workspace);
      expect(enabled.indexEnabled).toBe(true);

      const ready = await waitForStatus(
        () => service.getStatus(workspace),
        (status) => status.ready && !status.indexing,
      );
      expect(ready.indexEnabled).toBe(true);
      expect(ready.ready).toBe(true);
      expect(ready.fileCount).toBeGreaterThan(0);
      expect(existsSync(dbPath)).toBe(true);

      // 3) 关闭：开关回 false、构建停止，但索引库原样保留（重新启用不用重扫）。
      expect(typeof service.disableIndex).toBe("function");
      const disabled = await service.disableIndex!(workspace);
      expect(disabled.indexEnabled).toBe(false);
      expect(existsSync(dbPath)).toBe(true);
      const afterDisable = await service.getStatus(workspace);
      expect(afterDisable.indexEnabled).toBe(false);
      expect(afterDisable.indexing).toBe(false);

      // 4) 删除索引：目录与开关条目一起消失。
      await service.deleteIndex!(workspace);
      expect(existsSync(workspaceDir)).toBe(false);
      expect((await readIndexSettings(indexRoot)).workspaces).toEqual({});
      const afterDelete = await service.listIndexStatuses([workspace]);
      expect(afterDelete[0]?.indexEnabled).toBe(false);
      // 工作区目录已删，索引根下只剩开关文件这一份控制面数据。
      await expect(readdir(indexRoot)).resolves.toEqual([INDEX_SETTINGS_FILE]);
    } finally {
      await service.dispose();
    }
  }, 90_000);
});
