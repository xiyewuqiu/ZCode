import type { SurfaceAccessOptions } from "@zcode/client";
import type { WebAttachment, WebSessionLink, WebTarget } from "../platform/contract.js";

export type WebSessionAttachClientKind = "web" | "mobileRemote" | "mobileApp";
export type WebSessionAttachPhase = "idle" | "connecting" | "ready" | "offline" | "failed" | "closed";

export type WebSessionAttachUrlResult =
  | { readonly kind: "workbench" }
  | { readonly kind: "attach"; readonly link: WebSessionLink }
  | { readonly kind: "invalid"; readonly reason: "invalidAttachUrl" | "retiredRemoteUrl" };

export interface WebSessionAttachOptions {
  readonly link: WebSessionLink;
  readonly websocketUrl: string;
  readonly clientKind: WebSessionAttachClientKind;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
  readonly serverInfoUrl?: string;
  readonly requiredCapabilities?: SurfaceAccessOptions["requiredCapabilities"];
}

export interface WebSessionAttachStateChange {
  readonly phase: WebSessionAttachPhase;
  readonly previous: WebSessionAttachPhase;
  readonly generation?: number;
  readonly reason?: Error;
}

export interface WebSessionAttachController {
  readonly phase: WebSessionAttachPhase;
  readonly attachment: WebAttachment | undefined;
  readonly target: WebTarget | undefined;
  readonly error: Error | undefined;
  readonly onDidChange: (listener: (change: WebSessionAttachStateChange) => void) => { dispose(): void };
  connect(): Promise<WebAttachment>;
  reconnect(): Promise<WebAttachment>;
  disconnect(reason?: Error): void;
  dispose(): void;
}
