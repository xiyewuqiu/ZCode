import type { ProjectionContext } from "./context.js";
import { ProductProjection as Owner } from "./owner.js";

// 对外只暴露原投影方法，不暴露归约器可写的字段和索引操作。
// 直接导出原构造器：instanceof、原型方法及 Object.create 创建的候选共用同一个原型。
export type ProductProjection = Omit<Owner, keyof ProjectionContext>;
export const ProductProjection: {
  new (sessionId: string, logEpoch: string): ProductProjection;
  readonly prototype: ProductProjection;
} = Owner;

export { TransactionalMap } from "./transactional-map.js";
export type {
  ConversationEditTarget,
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
  SessionConfigSeed,
  SessionSubagentsSeed,
  SessionUsageSeed,
  StableForkCandidate,
  StableForkCandidateResolution,
} from "./types.js";
