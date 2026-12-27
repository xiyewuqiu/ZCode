export {
  RemoteServiceAccess,
  ServiceConnectionError,
  getSessionOperationIdentity,
  type ServiceAccessOptions,
  type ServiceConnectionCapabilities,
  type ServiceConnectionErrorCode,
  type SessionOperationIdentity,
} from "./remoteServiceAccess.js";
export {
  ServiceConnectionScope,
  connectViaProtocol,
  connectViaWebSocket,
  createProtocolServiceConnection,
  createWebSocketServiceConnection,
  type ServiceConnection,
  type ServiceConnectionOptions,
  type ServiceConnectionState,
  type ServiceConnectionStateChange,
  type SurfaceAccessOptions,
  type WebSocketConnectionCloseEvent,
  type WebSocketConnectionOptions,
} from "./websocket.js";
export {
  connectViaMessagePort,
  createMessagePortServiceConnection,
  createSurfaceServiceAccess,
  type MessagePortServiceConnection,
  type SurfaceConnectionTarget,
  type SurfaceServiceAccess,
} from "./messageport.js";
export {
  createSessionAttachController,
  type SessionAttachControllerOptions,
} from "./session-attach/controller.js";
export {
  assertSessionAttachTarget,
  phaseFromConnectionState,
  sameSessionAttachTarget,
  sessionAttachWorkspaceKey,
  type SessionAttachBinding,
  type SessionAttachController,
  type SessionAttachPermission,
  type SessionAttachPhase,
  type SessionAttachStateChange,
  type SessionAttachTarget,
} from "./session-attach/contract.js";
