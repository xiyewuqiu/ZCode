/**
 * 冷缓存预警的 React 接线（Wave 0.2）。
 *
 * 决策全部在 promptCacheColdWarningRules.ts（纯函数，可单测）；这里只负责三件事：
 * 1. 用**单个** setTimeout 对齐 TTL 边界，不做轮询（1h 的保留期不能靠 1s tick 烧 CPU）；
 * 2. “每次 cache write 只提醒一次”走账本，跨挂载/切会话后也不会重复弹；
 * 3. 提醒只是一条可关闭的横幅，永不参与发送门禁。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  createPromptCacheColdWarningLedger,
  evaluatePromptCacheColdWarning,
  readPromptCacheColdWarningEvidence,
  resolvePromptCacheRetention,
  type PromptCacheColdWarningLedger,
} from "@/v4/composer/promptCacheColdWarningRules.js";

/** 进程内共享账本：同一会话在多个挂载点之间只提醒一次。 */
const sharedLedger: PromptCacheColdWarningLedger = createPromptCacheColdWarningLedger();

/** setTimeout 的上限（2^31-1），超过会被浏览器当成 0 立刻触发。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface PromptCacheColdWarningBannerState {
  anchorKey: string;
  tokens: number;
}

export function usePromptCacheColdWarning(input: {
  snapshot: Pick<ConversationSnapshot, "rows" | "usage" | "control" | "config"> | null;
  /** 会话身份 key（workspaceIdentity||workspacePath + sessionId）；null = 草稿态不提醒。 */
  sessionKey: string | null;
  provider?: string | null;
  model?: string | null;
  /** 关闭入口；关闭后同一次缓存写入不再弹出。 */
  enabled?: boolean;
}): {
  banner: PromptCacheColdWarningBannerState | null;
  dismiss: () => void;
} {
  const { snapshot, sessionKey, provider, model, enabled = true } = input;

  const evidence = useMemo(
    () => readPromptCacheColdWarningEvidence(snapshot),
    [snapshot],
  );
  const retention = useMemo(
    () => resolvePromptCacheRetention({ provider, model }),
    [provider, model],
  );
  const turnRunning =
    snapshot?.control.phase === "running" || snapshot?.control.phase === "prewarming";

  // now 只在 TTL 边界上推进一次；初始值就是真实时钟，没有额外 tick。
  const [now, setNow] = useState(() => Date.now());
  const [shown, setShown] = useState<
    (PromptCacheColdWarningBannerState & { sessionKey: string }) | null
  >(null);

  const dueAt =
    evidence.lastCompletedTurnEndedAt === null || retention.confidence !== "declared"
      ? null
      : evidence.lastCompletedTurnEndedAt + retention.ttlMs;

  useEffect(() => {
    if (dueAt === null) {
      return;
    }
    const delay = dueAt - Date.now();
    // 已经越过边界：决策层立刻会给出结论，不再挂无效定时器。
    if (delay <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      setNow(Date.now());
    }, Math.min(delay + 50, MAX_TIMER_DELAY_MS));
    return () => {
      clearTimeout(timer);
    };
  }, [dueAt]);

  // 锚点换代（新一轮完成）后时钟必须跟着走，否则会拿旧 now 去比新锚点。
  useEffect(() => {
    setNow(Date.now());
  }, [evidence.anchorKey]);

  const decision = useMemo(
    () => evaluatePromptCacheColdWarning({ evidence, retention, now, turnRunning }),
    [evidence, retention, now, turnRunning],
  );

  useEffect(() => {
    if (!enabled || !sessionKey || decision.kind !== "cold") {
      return;
    }
    if (sharedLedger.wasHandled(sessionKey, decision.anchorKey)) {
      return;
    }
    // at most once per cache write：锚点 = 完成态 turn 的 turnId:endedAt。
    sharedLedger.markHandled(sessionKey, decision.anchorKey);
    setShown({
      anchorKey: decision.anchorKey,
      tokens: decision.tokens,
      sessionKey,
    });
  }, [decision, enabled, sessionKey]);

  const dismiss = useCallback(() => {
    setShown(null);
  }, []);

  // 会话切换、锚点换代（新一轮跑完）或主轮开始跑时，旧横幅立刻失效。
  const banner =
    shown &&
    enabled &&
    sessionKey !== null &&
    shown.sessionKey === sessionKey &&
    decision.kind === "cold" &&
    decision.anchorKey === shown.anchorKey
      ? { anchorKey: shown.anchorKey, tokens: shown.tokens }
      : null;

  return { banner, dismiss };
}
