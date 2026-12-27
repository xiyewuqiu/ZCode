// V4 宿主入口：协议定义归 shared，浏览器回放仅走 replay.ts。
export { ProductProjection, type SessionConfigSeed } from "./product-projection.js";
export {
  normalizeConversationEvent,
  type CanonicalAssistantSegmentFact,
  type CanonicalConversationFact,
  type CanonicalConversationOrigin,
  type CanonicalOpenSegmentIdentity,
  type CanonicalConversationPlacement,
  type CanonicalConversationVisibility,
  type CanonicalPassthroughFact,
  type CanonicalUserIntentFact,
  type ConversationNormalizationDiagnostic,
  type NormalizeConversationEventContext,
} from "./event-normalizer.js";
export {
  CommandInbox,
  type CommandInboxHost,
  type CommandInboxOutcome,
  type GuardDecision,
} from "./command-inbox.js";
export {
  createInitialConversationSnapshot,
  computeAvailability,
  computeInputRouting,
  deltaBumpsRevision,
  type AvailabilityContext,
  type SessionAvailabilityContext,
} from "./projection-state.js";
export {
  buildToolOutput,
  mapTurnHeaderOrigin,
  mapUserInputOrigin,
  mapTurnResultToHeaderState,
} from "./projection-rows.js";
export {
  ConversationTopicPublisher,
  PROJECTION_TERMINAL_RESERVE_BYTES,
  ProjectionPayloadTooLargeError,
  appendConversationSubscriberBuffer,
  conversationSubscriberBufferByteLimit,
  type ConversationSubscriberBufferLimits,
  type ConversationSubscriberBufferResult,
  type ConversationSubscribeParams,
  type ConversationSubscribeResult,
  type ConversationTopicPublisherOptions,
} from "./conversation-topic-publisher.js";
export {
  encodeConversationDeltasForLegacy,
  workflowRunDeltaGrowthUpperBound,
} from "./conversation-workflow-run-deltas.js";
export {
  SessionsIndexProjection,
  deriveSessionSummary,
  type SessionSummaryDeriveExtra,
} from "./sessions-index-projection.js";
export {
  SessionsIndexPublisher,
  type SessionsIndexSubscribeResult,
} from "./sessions-index-publisher.js";
export {
  WorkspaceConfigPublisher,
  type WorkspaceConfigSubscribeResult,
} from "./workspace-config-publisher.js";
export type { TopicFrameReservation } from "./topic-frame-reservation.js";
export {
  ColdSessionResumeCoordinator,
  V4SubscribeSessionUnavailableError,
  type ColdSessionResumeHost,
  type ColdSessionResumeOutcome,
} from "./cold-session-resume.js";
export {
  ConversationV4Gateway,
  V4CommandNoopError,
  V4CommandNotImplementedError,
  type ConversationV4GatewayOptions,
  type V4GatewayHost,
} from "./v4-gateway.js";
