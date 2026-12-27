import type { SurfaceServiceAccess } from "../messageport.js";
import { ServiceConnectionError } from "../remoteServiceAccess.js";
import type { ServiceConnection, ServiceConnectionStateChange } from "../websocket.js";
import {
  phaseFromConnectionState,
  type SessionAttachBinding,
  type SessionAttachController,
  type SessionAttachPhase,
  type SessionAttachStateChange,
} from "./contract.js";

export interface SessionAttachControllerOptions<
  TBinding extends SessionAttachBinding,
  TPreparation = void,
> {
  readonly access: SurfaceServiceAccess;
  /** Resolve the target using the caller's own source before opening this generation. */
  readonly prepare?: (signal: AbortSignal, previous?: TBinding) => Promise<TPreparation>;
  /** Resolve the session only through the connection supplied for this generation. */
  readonly bind: (
    connection: ServiceConnection,
    previous?: TBinding,
    preparation?: TPreparation,
  ) => Promise<TBinding>;
  readonly signal?: AbortSignal;
}

/**
 * Orchestrates one existing Surface SDK slot. It owns no command queue, lease,
 * snapshot, or protocol state; the injected bind function remains responsible
 * for the existing service/Source admission and session projection.
 */
export function createSessionAttachController<
  TBinding extends SessionAttachBinding,
  TPreparation = void,
>(
  options: SessionAttachControllerOptions<TBinding, TPreparation>,
): SessionAttachController<TBinding> {
  let phase: SessionAttachPhase = "idle";
  let current: TBinding | undefined;
  let flight: Promise<TBinding> | undefined;
  let attemptAbort: AbortController | undefined;
  let connectionSubscription: { dispose(): void } | undefined;
  let disposed = false;
  const listeners = new Set<(change: SessionAttachStateChange) => void>();

  function notify(change: SessionAttachStateChange): void {
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch (error) {
        queueMicrotask(() => { throw error; });
      }
    }
  }

  function setPhase(next: SessionAttachPhase, reason?: Error, generation?: number): void {
    if (phase === next && !reason) return;
    const previous = phase;
    phase = next;
    notify({ phase: next, previous, generation, reason });
  }

  function abortAttempt(): void {
    const attempt = attemptAbort;
    attemptAbort = undefined;
    attempt?.abort();
  }

  function watchConnection(connection: ServiceConnection, generation: number): void {
    connectionSubscription?.dispose();
    connectionSubscription = connection.onDidChangeState((change: ServiceConnectionStateChange) => {
      if (change.generation !== generation || disposed) return;
      if (change.state === "closing" || change.state === "closed") {
        current = undefined;
        setPhase(phaseFromConnectionState(change.state), change.reason, generation);
      }
    });
  }

  async function open(replace: boolean): Promise<TBinding> {
    if (disposed) throw new ServiceConnectionError("connection_aborted", 0, "not-started");
    if (!replace && current && phase === "ready") return current;
    if (flight) return flight;

    const previous = current;
    const attempt = new AbortController();
    attemptAbort = attempt;
    setPhase("connecting", undefined, previous?.connection.generation);
    const signal = options.signal ? AbortSignal.any([options.signal, attempt.signal]) : attempt.signal;

    const run = (async () => {
      let connection: ServiceConnection | undefined;
      try {
        signal.throwIfAborted();
        const preparation = options.prepare
          ? await options.prepare(signal, previous)
          : undefined as TPreparation;
        signal.throwIfAborted();
        connection = await (replace ? options.access.reconnect() : options.access.connect());
        signal.throwIfAborted();
        if (options.access.current !== connection || connection.state !== "ready") {
          throw new ServiceConnectionError("stale_connection", connection.generation, "not-started");
        }
        const binding = await options.bind(connection, previous, preparation);
        signal.throwIfAborted();
        if (options.access.current !== connection || connection.state !== "ready") {
          throw new ServiceConnectionError("stale_connection", connection.generation, "unknown");
        }
        current = binding;
        watchConnection(connection, connection.generation);
        if (options.access.current !== connection || connection.state !== "ready") {
          current = undefined;
          throw new ServiceConnectionError("stale_connection", connection.generation, "unknown");
        }
        setPhase("ready", undefined, connection.generation);
        return binding;
      } catch (error) {
        if (signal.aborted || disposed) {
          if (!disposed) setPhase("offline", error instanceof Error ? error : undefined);
          throw error instanceof Error
            ? error
            : new ServiceConnectionError("connection_aborted", 0, "not-started");
        }
        current = undefined;
        if (connection && options.access.current === connection) options.access.disconnect();
        if (!connection && replace && options.access.current) {
          // 连接前的目标核验失败时，不能把仍 ready 的旧代留给下一次无条件 connect。
          options.access.disconnect();
        }
        setPhase("failed", error instanceof Error ? error : undefined);
        throw error;
      } finally {
        if (attemptAbort === attempt) attemptAbort = undefined;
      }
    })();
    flight = run;
    try {
      return await run;
    } finally {
      if (flight === run) flight = undefined;
    }
  }

  const controller: SessionAttachController<TBinding> = {
    access: options.access,
    get phase() { return phase; },
    get current() { return current; },
    onDidChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    connect: () => open(false),
    reconnect: () => open(true),
    disconnect(reason) {
      if (disposed) return;
      abortAttempt();
      connectionSubscription?.dispose();
      connectionSubscription = undefined;
      current = undefined;
      options.access.disconnect();
      setPhase("offline", reason);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      abortAttempt();
      connectionSubscription?.dispose();
      connectionSubscription = undefined;
      current = undefined;
      options.access.dispose();
      setPhase("closed");
      listeners.clear();
    },
  };
  if (options.signal) {
    if (options.signal.aborted) controller.dispose();
    else options.signal.addEventListener("abort", () => controller.dispose(), { once: true });
  }
  return controller;
}
