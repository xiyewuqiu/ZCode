import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * `applyFileChanges` 必须先认领「库里已有数据」，否则会白跑一次全量索引。
 *
 * 真实故障链：进程重启后 `state.ready` 是 false，但索引库里可能已有几万个 chunk。
 * 第一次工具改文件时若直接判断 `!state.ready`，就会掉进全量索引分支，
 * 把整个工作区重新索引一遍。调用方是 `void engine.applyFileChanges(...)`（不 await），
 * 所以界面不卡在 await 上，但 Node 单线程会被 CPU 与 SQLite 写锁占满——
 * 用户感受到的就是「编辑完文件立刻发消息，界面卡住」。
 *
 * 实测开销（本机真实索引库，4098 文件 / 49557 chunk）：
 *   全表读取 chunks 内容 234MB → 5.1 秒，实际全量索引还要加解析、分块、嵌入，
 *   是分钟级；而 syncExternalReadyFlag 只是一次 COUNT(*)，稳态约 59ms。
 *
 * 这条用例用源码结构断言而不是构造完整引擎：完整引擎需要真实 workspace、
 * 嵌入 provider 与磁盘 IO，跑不动也测不准。这里守的是「调用顺序」这个契约本身。
 */

const INDEXER_SOURCE = readFileSync(
  resolve(process.cwd(), "packages/context-engine/src/indexer.ts"),
  "utf8",
);

/** 取出某个方法的源码片段（从方法签名到下一个同级方法）。 */
function methodBody(name) {
  const start = INDEXER_SOURCE.indexOf(`async ${name}(`);
  expect(start, `找不到方法 ${name}`).toBeGreaterThan(-1);
  // 下一个 `\n  async ` 或 `\n  private ` 就是方法边界。
  const rest = INDEXER_SOURCE.slice(start + 1);
  const nextMethod = rest.search(/\n {2}(?:private |async |public )/u);
  return nextMethod === -1 ? rest : rest.slice(0, nextMethod);
}

describe("ContextIndexer 的 ready 认领契约", () => {
  test("applyFileChanges 在判断 !state.ready 之前先调 syncExternalReadyFlag", () => {
    const body = methodBody("applyFileChanges");
    const syncIndex = body.indexOf("this.syncExternalReadyFlag(state)");
    const readyIndex = body.indexOf("if (!state.ready && !state.running)");

    expect(syncIndex, "applyFileChanges 缺少 syncExternalReadyFlag 调用").toBeGreaterThan(-1);
    expect(readyIndex, "applyFileChanges 缺少 ready 分支判断").toBeGreaterThan(-1);
    // 顺序是关键：先认领再判断。反过来等于没修。
    expect(
      syncIndex,
      "必须先 syncExternalReadyFlag 再判断 !state.ready，否则库里已有数据时仍会跑全量索引",
    ).toBeLessThan(readyIndex);
  });

  test("所有「未就绪则全量索引」的入口都先认领，不允许有遗漏", () => {
    // 这条守的是「新增查询入口时忘了同步」：任何出现该判断的方法都必须先 sync。
    const methodStarts = [...INDEXER_SOURCE.matchAll(/\n {2}(?:private )?(?:async )?([a-zA-Z]\w*)\(/gu)];
    const offenders = [];
    for (let index = 0; index < methodStarts.length; index += 1) {
      const match = methodStarts[index];
      const name = match[1];
      const from = match.index;
      const to = methodStarts[index + 1]?.index ?? INDEXER_SOURCE.length;
      const body = INDEXER_SOURCE.slice(from, to);
      if (!body.includes("if (!state.ready && !state.running)")) continue;
      if (!body.includes("this.syncExternalReadyFlag(state)")) offenders.push(name);
    }
    expect(
      offenders,
      `这些方法检查了 ready 却没有先认领库内已有数据：${offenders.join(", ")}`,
    ).toEqual([]);
  });
});
