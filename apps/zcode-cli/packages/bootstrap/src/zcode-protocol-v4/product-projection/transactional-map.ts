/**
 * 支持单层事务回滚的 Map，供 ProductProjection 的原子事件路径共享大侧表
 * （docs/v4-refactor/02-projection.md「原子事件事务」）。
 *
 * 性能问题根因：原子路径每个事件都把候选投影的全部侧表复制一份，按行建的几张表随历史线性增长，
 * 10800 行时每个工具事件约 1.7ms 花在复制上。改为候选与当前实例共享这些表，只在共享实例上记录
 * 写入前的状态：拒绝或抛错时撤销，接受时丢弃记录。
 *
 * 回滚必须连迭代顺序一起恢复：rowIdForMessageId 等按插入顺序取第一个匹配。新增键与改写已有键的值
 * 都不改变已有键的相对顺序，按记录撤销即可；删除事务开始前就存在的键（或 clear）会让它之后重新
 * 插入时排到末尾，所以第一次发生这种删除时，先还原出事务开始时的完整内容并保存，回滚时整表恢复。
 *
 * 只拦截 set / delete / clear。值对象不复制，与原来的浅复制相同：调用方只能整体替换值，不能原地
 * 修改值对象。
 */
export class TransactionalMap<K, V> extends Map<K, V> {
  /** 事务未开启时为 null；键 → 事务内第一次写入前是否存在及旧值。 */
  #firstWrites: Map<K, { existed: boolean; value: V | undefined }> | null = null;
  /** 第一次删除事务前已有的键时保存的事务开始状态；保存后不再逐键记录。 */
  #startState: Map<K, V> | null = null;

  constructor(entries?: Iterable<readonly [K, V]> | null) {
    // 不把 entries 交给 super：Map 构造函数会调用被覆盖的 set，而那时私有字段还没初始化。
    super();
    if (entries) for (const [key, value] of entries) super.set(key, value);
  }

  beginTransaction(): void {
    if (this.#firstWrites !== null) throw new Error("TransactionalMap: transaction already open");
    this.#firstWrites = new Map();
    this.#startState = null;
  }

  commitTransaction(): void {
    this.#firstWrites = null;
    this.#startState = null;
  }

  rollbackTransaction(): void {
    const firstWrites = this.#firstWrites;
    const startState = this.#startState;
    this.#firstWrites = null;
    this.#startState = null;
    if (startState !== null) {
      super.clear();
      for (const [key, value] of startState) super.set(key, value);
      return;
    }
    if (firstWrites === null) return;
    for (const [key, write] of firstWrites) {
      if (write.existed) super.set(key, write.value as V);
      else super.delete(key);
    }
  }

  override set(key: K, value: V): this {
    const firstWrites = this.#firstWrites;
    if (firstWrites !== null && this.#startState === null && !firstWrites.has(key)) {
      firstWrites.set(key, { existed: super.has(key), value: super.get(key) });
    }
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    const firstWrites = this.#firstWrites;
    if (firstWrites !== null && this.#startState === null && super.has(key)) {
      // 本事务里新增的键删掉后不影响已有键的顺序，回滚时再删一次即可；其余是事务前就有的键。
      if (firstWrites.get(key)?.existed !== false) this.#saveStartState(firstWrites);
    }
    return super.delete(key);
  }

  override clear(): void {
    const firstWrites = this.#firstWrites;
    if (firstWrites !== null && this.#startState === null && super.size > 0) {
      this.#saveStartState(firstWrites);
    }
    super.clear();
  }

  #saveStartState(firstWrites: ReadonlyMap<K, { existed: boolean; value: V | undefined }>): void {
    // 到这里为止只发生过新增键和改写已有键，已有键的相对顺序没变；撤销这两类写入即得到开始状态。
    const start = new Map<K, V>(this);
    for (const [key, write] of firstWrites) {
      if (write.existed) start.set(key, write.value as V);
      else start.delete(key);
    }
    this.#startState = start;
  }
}

/**
 * 原子事件结束时逐张提交或回滚共享大侧表。
 *
 * 每张表单独 try：某张表回滚抛错时，其余表照常回滚，所有事务都会关闭（rollbackTransaction 先关事务
 * 再恢复内容），不会因残留事务让之后每个事件都报 "transaction already open"、投影从此不可用。抛错那张
 * 表的内容可能只恢复了一部分，所以处理完后统一抛出，由调用方按投影故障处理；归约或 accept 的原始错误
 * 一并放进去，便于排查。
 */
export function settleTransactions(
  transactions: readonly TransactionalMap<unknown, unknown>[],
  accepted: boolean,
  failure: { error: unknown } | null,
): void {
  const errors: unknown[] = [];
  for (const map of transactions) {
    try {
      if (accepted) map.commitTransaction();
      else map.rollbackTransaction();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 0) return;
  if (failure) errors.push(failure.error);
  throw new AggregateError(errors, "ProductProjection atomic event settle failed");
}

/**
 * 原子事务里共享一张大侧表：已是 TransactionalMap 时开启事务并共享同一实例。
 *
 * 不是 TransactionalMap 时照原来的方式复制一次，候选拿到可事务化的副本，提交后当前实例也换成它。
 * 正常路径不会走到：rewind 重建与冷恢复结束都直接生成 TransactionalMap，回归测试逐事件断言这一点。
 * 保留它是为了这条不变量被破坏时退化为整份复制（只是变慢），而不是共享一张无法回滚的普通 Map。
 */
export function shareForTransaction<K, V>(
  map: Map<K, V>,
  transactions: TransactionalMap<unknown, unknown>[],
): Map<K, V> {
  if (!(map instanceof TransactionalMap)) return new TransactionalMap(map);
  map.beginTransaction();
  transactions.push(map as TransactionalMap<unknown, unknown>);
  return map;
}
