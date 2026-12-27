import { utf8JsonByteLength } from "@zcode/shared/zcode-protocol-v4";

/** 只记一次原生增量。条数本身挡不住大行反复 upsert，故再按序列化字节淘汰。 */
export class RetainedTopicLog<T> {
  private readonly entries: Array<{ seq: number; value: T; bytes: number }> = [];
  private retainedBytes = 0;
  private floorSeq = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {
    if (![maxEntries, maxBytes].every((limit) => Number.isSafeInteger(limit) && limit >= 0)) {
      throw new RangeError("Topic log limits must be non-negative safe integers");
    }
  }

  reset(seq: number): void {
    this.entries.length = 0;
    this.retainedBytes = 0;
    this.floorSeq = seq;
  }

  /** false 表示连当前增量也无法从上一次提交连续应用，在线订阅同样必须重取快照。 */
  append(seq: number, value: T): boolean {
    return this.appendMeasured(seq, value, utf8JsonByteLength(value));
  }

  /**
   * 记录已完成的字节计量，避免 publisher 在水位写入一半后才因序列化失败抛错。
   * 这是发布事务的最后一道本地闸门；调用方先完成整批计量，再逐条提交。
   */
  appendMeasured(seq: number, value: T, bytes: number): boolean {
    if (seq !== (this.entries.at(-1)?.seq ?? this.floorSeq) + 1) {
      this.reset(seq);
      return false;
    }
    this.entries.push({ seq, value, bytes });
    this.retainedBytes += bytes;
    while (this.entries.length > this.maxEntries || this.retainedBytes > this.maxBytes) {
      const evicted = this.entries.shift()!;
      this.floorSeq = evicted.seq;
      this.retainedBytes -= evicted.bytes;
    }
    return true;
  }

  /** 只判连续性，不为每个慢观察者复制一份日志切片。 */
  covers(seq: number, current: number): boolean {
    return Number.isSafeInteger(seq) && seq >= this.floorSeq && seq <= current &&
      current === (this.entries.at(-1)?.seq ?? this.floorSeq);
  }

  /** null 与 [] 有意分离：前者缺口不能修，后者为已对齐的合法水位。 */
  since(seq: number, current: number): T[] | null {
    if (!this.covers(seq, current)) return null;
    return this.entries.slice(seq - this.floorSeq).map((entry) => entry.value);
  }
}
