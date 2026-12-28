import { TID_V4_RETRY_SUBSCRIBE } from "@zcode/shared/test-ids";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { SessionResidentAccessView, SessionResidentNoticeState } from "./contract.js";

export interface SessionResidentAccessNoticeCopy {
  readonly checking: string;
  readonly readonly: string;
  readonly takingOver: string;
  readonly failed: string;
  readonly reconnecting: string;
  readonly disconnected: string;
  readonly unavailable: string;
  readonly viewOnly: string;
  readonly ownerBusy: string;
  readonly backgroundRunning: string;
  readonly takeover: string;
  readonly reconnect: string;
}

export interface SessionResidentAccessNoticeProps {
  readonly view: SessionResidentAccessView;
  readonly copy: SessionResidentAccessNoticeCopy;
  /** 由现有 service 门面执行；组件不保存 lease，也不自动重试。 */
  readonly onTakeover?: () => Promise<void>;
  /** 只允许调用方显式建立新一代订阅。 */
  readonly onReconnect?: () => void;
}

const messageKey = {
  checking: "checking",
  readonly: "readonly",
  "taking-over": "takingOver",
  failed: "failed",
  reconnecting: "reconnecting",
  disconnected: "disconnected",
  unavailable: "unavailable",
} as const satisfies Record<SessionResidentNoticeState, keyof SessionResidentAccessNoticeCopy>;

/**
 * 会话驻留提示的唯一展示组件。它只消费已接受的 access view，不读取旧快照来猜写权。
 * 接管和重连都是显式回调，组件本身不发协议、不重放输入、不创建第二份状态。
 */
export function SessionResidentAccessNotice({
  view,
  copy,
  onTakeover,
  onReconnect,
}: SessionResidentAccessNoticeProps) {
  if (!view.visible || view.state === "owner") return null;

  const state = view.state;
  const takingOver = state === "taking-over";
  // 修复原因（2026-12-28）：只有当前页面确实提供接管按钮时，才提示用户可以接管。
  const showTakeover = Boolean(onTakeover) && (takingOver ||
    (view.canTakeover && (state === "readonly" || state === "failed")));
  const message = (state === "readonly" || state === "failed") && !showTakeover
    ? copy.viewOnly
    : state === "failed" && view.ownerBusy
      ? copy.ownerBusy
      : copy[messageKey[state]];
  const showReconnect =
    Boolean(onReconnect) && (state === "unavailable" || state === "disconnected");

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="session-access"
      data-state={state}
      className="flex w-full min-w-0 flex-wrap items-center gap-2 rounded-xl border border-border bg-surface px-4 py-3 text-ui-base text-foreground-subtle"
    >
      <span className="min-w-0 flex-1 break-words">
        {message}
        {view.backgroundRunning && (state === "readonly" || state === "failed") ? (
          <span className="block" data-testid="session-background-running">{copy.backgroundRunning}</span>
        ) : null}
      </span>
      {showTakeover ? (
        <Button
          type="button"
          data-testid="session-takeover"
          aria-busy={takingOver}
          disabled={takingOver}
          onClick={() => {
            if (!takingOver) void onTakeover?.();
          }}
        >
          {takingOver ? <LoaderCircle className="mr-1.5 size-4 animate-spin" /> : null}
          {copy.takeover}
        </Button>
      ) : null}
      {showReconnect ? (
        <Button
          type="button"
          variant="outline"
          data-testid={TID_V4_RETRY_SUBSCRIBE}
          onClick={onReconnect}
        >
          {copy.reconnect}
        </Button>
      ) : null}
    </div>
  );
}
