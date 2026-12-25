import type { ContextSymbol } from "./contract.js";
import type { ContextSqliteStore } from "./sqliteStore.js";

/**
 * 按 `target_symbol` 反查重绑 `edges.target_file`（v3 M2 边陈旧修复）。
 *
 * 解决两类增量陈旧：
 * 1. 文件 A 新增/重命名导出符号 foo，别处 `target_file IS NULL` 的 foo 引用边仍悬空；
 * 2. 文件 A 删掉符号 foo，别处指向 A 的 foo 边仍留着过期 target_file
 *    （`edges.target_file` 没有外键约束，删文件不会级联清理）。
 *
 * 只做「唯一导出者」判定，避免把重名符号错误绑定。
 */
export function reconcileEdgeTargets(input: {
  store: ContextSqliteStore;
  symbolsByFile: ReadonlyMap<string, readonly ContextSymbol[]>;
  changedFiles: readonly string[];
}): void {
  const { store, symbolsByFile, changedFiles } = input;
  if (changedFiles.length === 0) return;

  const exportedOwners = new Map<string, Set<string>>();
  for (const [filePath, symbols] of symbolsByFile) {
    for (const symbol of symbols) {
      if (!symbol.exported) continue;
      let owners = exportedOwners.get(symbol.name);
      if (!owners) {
        owners = new Set<string>();
        exportedOwners.set(symbol.name, owners);
      }
      owners.add(filePath);
    }
  }

  const updates = new Map<string, Map<string, string | null>>();
  for (const filePath of new Set(changedFiles)) {
    const declared = new Set(
      (symbolsByFile.get(filePath) ?? [])
        .filter((symbol) => symbol.exported)
        .map((symbol) => symbol.name),
    );
    const mapping = new Map<string, string | null>();
    // 过期绑定：文件已不再声明该符号 → 重绑到唯一其它导出者，否则置空。
    for (const targetSymbol of store.listEdgeTargetSymbolsForFile(filePath)) {
      if (declared.has(targetSymbol)) continue;
      const owners = exportedOwners.get(targetSymbol);
      mapping.set(
        targetSymbol,
        owners && owners.size === 1 ? (owners.values().next().value ?? null) : null,
      );
    }
    // 新增绑定：唯一导出且在本文件 → 填满悬空边。
    for (const name of declared) {
      const owners = exportedOwners.get(name);
      if (owners && owners.size === 1 && owners.has(filePath)) {
        mapping.set(name, filePath);
      }
    }
    if (mapping.size > 0) updates.set(filePath, mapping);
  }
  if (updates.size === 0) return;

  store.runTransaction(() => {
    for (const [filePath, mapping] of updates) {
      store.reconcileEdgeTargetsInTransaction(filePath, mapping);
    }
  });
}
