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
export * from "./session-attach/index.js";
