// Host 装配入口。浏览器只从 context.ts 加载描述符，不能通过本入口加载监听与索引实现。
export { IContextService } from "./context.js";
export {
  createContextService,
  type ContextService,
  type CreateContextServiceOptions,
} from "./contextService.js";
export { createFileSummaryEnricher, createLineageModelEnricher } from "./lineageEnricher.js";
