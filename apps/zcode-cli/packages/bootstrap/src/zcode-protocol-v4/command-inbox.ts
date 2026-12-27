// Legacy compatibility path for the V4 CommandInbox.
// The implementation lives in the commands subdomain; keep this barrel so existing imports do not move.
export {
  CommandInbox,
  isCommandTargetCurrent,
  mayInterruptForeground,
  queueItemIdForCommand,
} from "./commands/inbox.js";
export type {
  CommandInboxHost,
  CommandInboxOutcome,
  GuardDecision,
  PersistentCommandAck,
} from "./commands/inbox.js";
