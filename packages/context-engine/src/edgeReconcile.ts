import type { ContextSymbol } from "./contract.js";
import type { ContextSqliteStore } from "./sqliteStore.js";

const EDGE_PAGE_SIZE = 512;
const CHECK_INTERVAL = 128;

/**
 * 文件更新已替换旧声明，但没有外键的 target_file 还指向旧文件。
 * 只修复受影响的目标，保留 source_file、引用类型、行号与未重算的源文件边。
 */
export function reconcileEdgeTargets(input: {
  store: ContextSqliteStore;
  symbolsByFile: ReadonlyMap<string, readonly ContextSymbol[]>;
  changedFiles: readonly string[];
  /** true 表示本代已失效；写事务会再次用其反向谓词校验。 */
  isInterrupted?: () => boolean;
}): void {
  const { store, symbolsByFile, changedFiles } = input;
  assertReconcileActive(input);
  if (changedFiles.length === 0) return;

  const affected = new Set<string>();
  const deleted = new Set<string>();
  const fileExists = store.db.prepare("SELECT 1 FROM files WHERE file_path = ?");
  let index = 0;
  for (const filePath of new Set(changedFiles)) {
    if (++index % CHECK_INTERVAL === 0) assertReconcileActive(input);
    for (const symbol of symbolsByFile.get(filePath) ?? []) affected.add(symbol.name);
    for (const name of store.listEdgeTargetSymbolsForFile(filePath)) affected.add(name);
    // 没有声明的文件仍可被 import；只有 files 行确实消失才解除模块边。
    if (!symbolsByFile.has(filePath) && !fileExists.get(filePath)) deleted.add(filePath);
  }

  // A、B 同名时隐式调用原来就是 NULL。移除 B 后，B 的旧声明和反向绑定都已不存在，
  // 单查 changedFiles 永远找不到这种调用。只补查悬空符号名，不把所有调用行装进内存。
  const unbound = new Set<string>();
  const dangling = store.db.prepare(
    "SELECT DISTINCT target_symbol FROM edges WHERE target_file IS NULL AND kind <> 'import'",
  );
  for (const row of dangling.iterate()) {
    if (++index % CHECK_INTERVAL === 0) assertReconcileActive(input);
    unbound.add(row.target_symbol as string);
  }

  // 每个名字只需记住唯一导出文件或歧义，不需要为热门符号保存所有候选文件的笛卡尔积。
  const owners = new Map<string, string | null>();
  const hasPrivateDeclaration = new Set<string>();
  for (const [filePath, symbols] of symbolsByFile) {
    if (++index % CHECK_INTERVAL === 0) assertReconcileActive(input);
    for (const symbol of symbols) {
      if (!affected.has(symbol.name) && !unbound.has(symbol.name)) continue;
      if (!symbol.exported) {
        hasPrivateDeclaration.add(symbol.name);
        continue;
      }
      const owner = owners.get(symbol.name);
      owners.set(symbol.name, owner === undefined || owner === filePath ? filePath : null);
    }
  }
  for (const name of unbound) if (owners.get(name)) affected.add(name);
  unbound.clear();
  assertReconcileActive(input);

  // 以边 id 分页，不拼接 IN (...)，也不让单个高扇出符号占住整个事务。
  // 仅按 (target_file, target_symbol) 批改会把同名的显式 import、本地声明和隐式调用一起改错。
  const references = store.db.prepare(
    `SELECT id, source_file, target_file FROM edges
     WHERE target_symbol = ? AND kind <> 'import' AND id > ? ORDER BY id LIMIT ?`,
  );
  const imports = store.db.prepare(
    `SELECT target_file FROM edges WHERE source_file = ? AND kind = 'import'
     AND target_file IS NOT NULL ORDER BY id`,
  );
  const orphanImports = store.db.prepare(
    "SELECT id FROM edges WHERE target_file = ? AND kind = 'import' AND id > ? ORDER BY id LIMIT ?",
  );
  const update = store.db.prepare("UPDATE edges SET target_file = ? WHERE id = ?");
  const pending: Array<{ id: number; target: string | null }> = [];
  const flush = (): void => {
    if (!pending.length) return;
    assertReconcileActive(input);
    store.runTransaction(() => {
      for (const { id, target } of pending) {
        if (Number(update.run(target, id).changes) !== 1) {
          throw new Error("context-engine: edge target update skipped");
        }
      }
    }, () => !input.isInterrupted?.());
    pending.length = 0;
  };
  const schedule = (id: number, target: string | null): void => {
    pending.push({ id, target });
    if (pending.length >= EDGE_PAGE_SIZE) flush();
  };

  for (const filePath of deleted) {
    let after = 0;
    while (true) {
      assertReconcileActive(input);
      const rows = orphanImports.all(filePath, after, EDGE_PAGE_SIZE);
      for (const row of rows) {
        after = row.id as number;
        schedule(after, null);
      }
      if (rows.length < EDGE_PAGE_SIZE) break;
    }
  }

  for (const name of affected) {
    if (++index % CHECK_INTERVAL === 0) assertReconcileActive(input);
    const owner = owners.get(name);
    // 全仓只有一个公开声明文件且无私有同名声明时，所有优先级都指向它。
    // 同理，已无任何声明时直接置空；这两种情形不必逐调用方查 import 表。
    const needsScope = owner === null || hasPrivateDeclaration.has(name);
    const declares = (path: string) => symbolsByFile.get(path)?.some((symbol) => symbol.name === name);
    let after = 0;
    while (true) {
      const rows = references.all(name, after, EDGE_PAGE_SIZE);
      const bySource = new Map<string, string | null>();
      for (const row of rows) {
        after = row.id as number;
        const source = row.source_file as string;
        let target = needsScope ? bySource.get(source) : owner ?? null;
        if (target === undefined) {
          // 与 resolveAllWorkspaceEdges 一致：显式导入顺序 > 本地声明 > 全仓唯一导出。
          target = declares(source) ? source : owner ?? null;
          for (const imported of imports.iterate(source)) {
            const path = imported.target_file as string;
            if (declares(path)) {
              target = path;
              break;
            }
          }
          bySource.set(source, target);
        }
        if (row.target_file !== target) schedule(after, target);
      }
      if (rows.length < EDGE_PAGE_SIZE) break;
      assertReconcileActive(input);
    }
  }
  flush();
  assertReconcileActive(input);
}

function assertReconcileActive(input: { isInterrupted?: () => boolean }): void {
  if (!input.isInterrupted?.()) return;
  // 过期代不得静默返回，否则全量执行体会错误发布 complete。
  const error = new Error("context-engine: index generation changed during edge reconcile") as Error & {
    code?: string;
  };
  error.code = "index_generation_changed";
  throw error;
}
