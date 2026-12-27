import type { CancellationToken, Event } from "./foundation.js";

export interface IChannel {
  call<T>(command: string, arg?: any, cancellationToken?: CancellationToken): Promise<T>;
  listen<T>(event: string, arg?: any): Event<T>;
}

export interface IServerChannel<TContext = string> {
  call<T>(
    ctx: TContext,
    command: string,
    arg?: any,
    cancellationToken?: CancellationToken,
  ): Promise<T>;
  listen<T>(ctx: TContext, event: string, arg?: any): Event<T>;
}

export const enum RequestType {
  Promise = 100,
  PromiseCancel = 101,
  EventListen = 102,
  EventDispose = 103,
}

export const enum ResponseType {
  Initialize = 200,
  PromiseSuccess = 201,
  PromiseError = 202,
  PromiseErrorObj = 203,
  EventFire = 204,
  EventError = 205,
}

// PromiseError 的编码和还原必须共用同一份白名单；不能遍历 Error 上的任意业务字段。
const promiseErrorFields = [
  "code",
  "kind",
  "status",
  "retryAfterMs",
  "data",
  "detail",
  "details",
  "taskId",
  "traceId",
  "retryable",
  // Host 的远程等待点用 profileId 指明实际操作线路，必须继续透传。
  "profileId",
] as const;

type PromiseErrorInfo = Pick<Error, "name" | "message"> &
  Partial<Record<(typeof promiseErrorFields)[number], unknown>>;

export type PromiseErrorData = PromiseErrorInfo & { stack: string[] | undefined };

export function copyPromiseErrorFields(source: PromiseErrorInfo, target: PromiseErrorInfo): void {
  for (const key of promiseErrorFields) {
    const value = source[key];
    if (value !== undefined) target[key] = value;
  }
}

export type IRawResponse =
  | { type: ResponseType.Initialize }
  | { type: ResponseType.PromiseSuccess; id: number; data: any }
  | { type: ResponseType.PromiseError; id: number; data: PromiseErrorData }
  | { type: ResponseType.PromiseErrorObj; id: number; data: any }
  | { type: ResponseType.EventFire; id: number; data: any }
  | {
      type: ResponseType.EventError;
      id: number;
      data: { name: string; message: string; code?: string; stack?: string[] };
    };

export type IHandler = (response: IRawResponse) => void;

export interface IChannelServer<TContext = string> {
  registerChannel(channelName: string, channel: IServerChannel<TContext>): void;
  ready?(): void;
}

export interface IChannelClient {
  getChannel<T extends IChannel>(channelName: string): T;
}
