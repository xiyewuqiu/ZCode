/**
 * Host 驻留能力的唯一公开入口。
 *
 * `session-resident/` 只承载实现拆分；Host 装配、服务门面和其他 desktop
 * 适配层都必须从本文件导入，避免把 owner、订阅或工具的内部路径扩散出去。
 */
export {
  createSessionResidentBridge,
  createSessionResidentOwnerBridge,
  NOOP_SESSION_RESIDENT_HOST_LOGGER,
  createSessionResidentError,
  createSessionResidentOwnerRevokedError,
  createSessionResidentReadonlyError,
  isSessionResidentOwnerUnavailableError,
  sessionResidentErrorCode,
  sessionResidentErrorMessage,
  sessionResidentSessionKeyOf,
  stripTrustedCarrier,
  withTrustedCarrier,
  workspaceFieldsOf,
} from "./session-resident/index.js";
export type {
  SessionResidentBridge,
  SessionResidentBridgeAcquireInput,
  SessionResidentBridgeAcquireOutcome,
  SessionResidentBridgeLogger,
  SessionResidentBridgeOptions,
  SessionResidentBridgeReadInput,
  SessionResidentBridgeReadMethod,
  SessionResidentBridgeReadOutcome,
  SessionResidentBridgeTakeoverInput,
  SessionResidentBridgeTakeoverOutcome,
  SessionResidentLocalOwner,
  SessionResidentOwnerBridge,
  SessionResidentOwnerBridgeOptions,
  SessionResidentHostLogger,
} from "./session-resident/index.js";
