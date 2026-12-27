/** Core 持有关闭与空闲证明，进程适配器仅把当前消息交给它。 */
export interface CoreSupervisionPort {
  isStopping(): boolean;
  getUpdateGate(): {
    handle(
      message: unknown,
      generation: number,
      send: (message: unknown) => Promise<void>,
      shutdown: (requestId: string) => void,
    ): Promise<void>;
  } | undefined;
  requestShutdown(reason: "SIGINT" | "SIGTERM" | "parent-disconnected" | "requested" | "idle", requestId?: string): void;
}
