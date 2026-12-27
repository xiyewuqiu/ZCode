/** Host 装配与 attachment 共用的驻留入口；不导出可变 grant、订阅记录或请求关联表。 */
export { createSessionResidentBridge } from "./bridge.js";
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
} from "./bridge-types.js";
export { createSessionResidentOwnerBridge } from "./owner-bridge.js";
export type {
  SessionResidentLocalOwner,
  SessionResidentOwnerBridge,
  SessionResidentOwnerBridgeOptions,
} from "./owner-types.js";
export {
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
  type SessionResidentHostLogger,
} from "./utils.js";
