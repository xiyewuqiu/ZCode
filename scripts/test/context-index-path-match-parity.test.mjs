import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextSqliteStore } from "../../packages/context-engine/src/sqliteStore.ts";
import { findFilePathsMatching } from "../../packages/context-engine/src/sqliteQueries.ts";

/**
 * findFilePathsMatching 的性能改造必须保持排序语义。
 *
 * 旧实现：把 `SELECT file_path FROM files` 全量拉进 JS 再逐条 includes。
 * 真实库 15775 文件实测 11.77ms/次，而它出现在**每次** hybrid 查询的
 * focus_proximity 召回里（hybridQuery.ts），属于无条件税。
 *
 * 新实现：SQL 侧先用 instr(lower(...)) 过滤掉不可能命中的行，再在 JS 里精算
 * 命中数与排序，实测 1.21ms/次。
 *
 * 这条改造唯一的风险是**顺序变了**——检索排序变了就是结果质量变了，而且
 * 没有任何异常或日志会提示。所以这里用同一份参照实现做对拍。
 */

const silentLogger = { warn() {}, info() {}, debug() {}, error() {} };

/** 旧实现的逐字复刻，作为对拍基准。 */
function referenceMatch(paths, tokens, limit) {
  if (tokens.length === 0) return [];
  const matched = new Map();
  for (const filePath of paths) {
    const lower = filePath.toLowerCase();
    let hits = 0;
    for (const token of tokens) {
      if (lower.includes(token)) hits += 1;
    }
    if (hits > 0) matched.set(filePath, hits);
  }
  return [...matched.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([path]) => path);
}

function openStoreWithPaths(paths) {
  const dir = mkdtempSync(join(tmpdir(), "zcode-path-match-"));
  const store = ContextSqliteStore.open(dir, silentLogger);
  store.runTransaction(() => {
    for (const filePath of paths) {
      store.upsertFileInTransaction({
        meta: {
          filePath,
          language: "typescript",
          textOnly: false,
          mtimeMs: 1,
          size: 1,
          sha256: `sha-${filePath}`,
          totalTokens: 1,
          imports: [],
          updatedAt: 1,
        },
        symbols: [],
        chunks: [],
      });
    }
  });
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { force: true, recursive: true });
    },
  };
}

const SAMPLE_PATHS = [
  "packages/provider/src/config-service.ts",
  "packages/provider/src/registry-service.ts",
  "packages/provider/src/facades.ts",
  "packages/ui/src/settings/ModelProviderSection.tsx",
  "packages/ui/src/settings/model-provider-section/Detail.tsx",
  "apps/zcode-cli/packages/bootstrap/src/app/remote-model-discovery.ts",
  "apps/zcode-cli/packages/bootstrap/src/app/session-facade.ts",
  "packages/context-engine/src/indexer.ts",
  "packages/context-engine/src/sqliteQueries.ts",
  "docs/model-provider-remote-model-discovery.md",
  "docs/context-engine-design.md",
  "scripts/test/context-index-trigram-content-mode.test.mjs",
  "packages/desktop/test/providerPrefix.test.ts",
];

describe("findFilePathsMatching", () => {
  test("与旧实现逐字同序（多 token）", () => {
    const { store, cleanup } = openStoreWithPaths(SAMPLE_PATHS);
    try {
      const tokens = ["provider", "config", "src"];
      expect(findFilePathsMatching(store, tokens, 20)).toEqual(
        referenceMatch(SAMPLE_PATHS, tokens, 20),
      );
    } finally {
      cleanup();
    }
  });

  test("单 token 同序", () => {
    const { store, cleanup } = openStoreWithPaths(SAMPLE_PATHS);
    try {
      const tokens = ["context"];
      expect(findFilePathsMatching(store, tokens, 20)).toEqual(
        referenceMatch(SAMPLE_PATHS, tokens, 20),
      );
    } finally {
      cleanup();
    }
  });

  test("token 大小写敏感：只 lower 化路径，token 由调用方给成小写", () => {
    // 既有契约：实现只对 file_path 做 toLowerCase()，token 原样参与 includes。
    // 调用方（hybridQuery 的 termTokens）本身就产出小写。钉住它，
    // 避免有人"顺手"把 token 也 lower 化而改变命中集。
    const { store, cleanup } = openStoreWithPaths(SAMPLE_PATHS);
    try {
      expect(findFilePathsMatching(store, ["PROVIDER"], 20)).toEqual([]);
      expect(findFilePathsMatching(store, ["provider"], 20)).toEqual(
        referenceMatch(SAMPLE_PATHS, ["provider"], 20),
      );
    } finally {
      cleanup();
    }
  });

  test("limit 截断行为一致", () => {
    const { store, cleanup } = openStoreWithPaths(SAMPLE_PATHS);
    try {
      const tokens = ["packages", "src"];
      expect(findFilePathsMatching(store, tokens, 3)).toEqual(
        referenceMatch(SAMPLE_PATHS, tokens, 3),
      );
    } finally {
      cleanup();
    }
  });

  test("无人命中时返回空（不能因 SQL 侧过滤把空集变成异常）", () => {
    const { store, cleanup } = openStoreWithPaths(SAMPLE_PATHS);
    try {
      expect(findFilePathsMatching(store, ["nonexistenttokenxyz"], 20)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("空 token 列表返回空", () => {
    const { store, cleanup } = openStoreWithPaths(SAMPLE_PATHS);
    try {
      expect(findFilePathsMatching(store, [], 20)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("命中数优先于字典序（命中多的排在前面）", () => {
    const { store, cleanup } = openStoreWithPaths(SAMPLE_PATHS);
    try {
      // "provider" 命中 3 个 token 的路径必须排在只命中 1 个的前面。
      const result = findFilePathsMatching(store, ["provider", "src", "config"], 20);
      expect(result[0]).toBe("packages/provider/src/config-service.ts");
    } finally {
      cleanup();
    }
  });
});
