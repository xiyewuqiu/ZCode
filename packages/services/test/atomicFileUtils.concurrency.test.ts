import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { updateJsonObjectFile } from "../src/fs/atomicFileUtils.js";

/**
 * `updateJsonObjectFile` 的并发语义。
 *
 * 这个函数被命令、技能、MCP、插件等多条互不相干的写入方共用同一个 config.json。
 * 修复前「读 → 合并 → 写」整段没有锁，并发时后写者拿旧快照整份回写，
 * 会把对方刚写入的字段覆盖掉——用户会看到刚保存的 MCP server 莫名消失。
 * 下面用「多个写入方各自只改自己的字段」直接验证不会互相覆盖。
 */

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "config-race-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "config.json");
  await writeFile(file, JSON.stringify({ base: true }, null, 2));
  return file;
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
}

describe("updateJsonObjectFile 并发", () => {
  test("并发写入不同字段时全部保留", async () => {
    const file = await fixture();
    // 20 个写入方，各自只写自己的键。没有锁时几乎必然丢字段。
    const writers = Array.from({ length: 20 }, (_, index) =>
      updateJsonObjectFile(file, (current) => ({ ...current, [`field${index}`]: index })),
    );
    await Promise.all(writers);

    const result = await readJson(file);
    expect(result.base).toBe(true);
    for (let index = 0; index < 20; index += 1) {
      expect(result[`field${index}`]).toBe(index);
    }
  });

  test("并发读改写同一个键时结果仍是其中某一方的完整值", async () => {
    const file = await fixture();
    await Promise.all(
      Array.from({ length: 10 }, () =>
        updateJsonObjectFile(file, (current) => ({
          ...current,
          counter: ((current.counter as number | undefined) ?? 0) + 1,
        })),
      ),
    );
    // 串行化后计数应等于写入方数量；无锁时通常远小于它。
    expect((await readJson(file)).counter).toBe(10);
  });

  test("update 抛错时不写坏文件", async () => {
    const file = await fixture();
    await expect(
      updateJsonObjectFile(file, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // 原内容必须完好，且锁已释放（后续写入能成功）。
    expect(await readJson(file)).toEqual({ base: true });
    await updateJsonObjectFile(file, (current) => ({ ...current, after: 1 }));
    expect((await readJson(file)).after).toBe(1);
  });
});
