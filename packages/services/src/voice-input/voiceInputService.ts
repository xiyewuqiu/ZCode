import { Emitter } from "@zcode/rpc";
import type { ApiClient } from "@zcode/shared";
import type { WebSocket } from "undici";
import type { IVoiceInputService, VoiceInputEvent } from "./contract.js";

/**
 * 官方语音识别（ASR ticket + WebSocket）已下线：不申请 ticket、不建连、不转发音频。
 * 保留 IVoiceInputService 形状；start 立即通过 onEvent 返回 unavailable，UI 可正常收起录音态。
 */
export function createVoiceInputService(_options: {
  apiClient: ApiClient;
  getToken: () => Promise<string | null | undefined>;
  resolveOrigin: () => Promise<string>;
  createSocket: (url: string) => Promise<{ socket: WebSocket; viaProxy: boolean }>;
}): IVoiceInputService & { dispose(): void } {
  const emitter = new Emitter<VoiceInputEvent>();
  return {
    onEvent: emitter.event,
    async start({ attemptId }: { attemptId: string; language: "zh-CN" | "en-US" }) {
      emitter.fire({ attemptId, type: "error", code: "unavailable" });
    },
    async sendAudio() {},
    async finish({ attemptId }: { attemptId: string }) {
      emitter.fire({ attemptId, type: "error", code: "unavailable" });
    },
    async cancel() {},
    dispose() {
      emitter.dispose();
    },
  };
}
