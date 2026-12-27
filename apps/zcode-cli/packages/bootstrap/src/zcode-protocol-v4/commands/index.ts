// V4 命令子域的显式公开桶。
// 旧实现路径继续保留，新增调用方从这里进入，避免 gateway/executor 各自拼一套导出表。
export {
  CommandInbox,
  isCommandTargetCurrent,
  mayInterruptForeground,
  queueItemIdForCommand,
} from "./inbox.js";
export type {
  CommandInboxHost,
  CommandInboxOutcome,
  GuardDecision,
  PersistentCommandAck,
} from "./inbox.js";
export {
  V4CommandExecutor,
  V4SelectionSideChatRestrictedCommandError,
  commandAdmissionOf,
  commandExecutionContextOf,
} from "./executor.js";
export type {
  V4AdmittedCommandEnvelope,
  V4CommandAdmission,
  V4CommandExecutionContext,
} from "./executor.js";
export { NATIVE_HANDLERS } from "./handlers/index.js";
export type { NativeCommandType } from "./handlers/index.js";
export type {
  V4CommandCoreHost,
  V4CommandLogger,
  V4QueueItemCommand,
  V4SessionRecordView,
  V4StableForkTargetResolution,
} from "./types.js";
