import { useEffect, useRef, useState } from "react";
import type { useOnboardingRecordService } from "@/hooks/useOnboardingRecordService.js";
import { logger } from "@/logger.js";

/**
 * 引导触发判定：本地记录里没有条目时 needsOnboarding=true（null 表示异步判定中）。
 * 超时、rejection 或 record 服务不可用一律保守判 false，防止老用户被误弹引导。
 */
export function useOnboardingTrigger(options: {
  onboardingRecord: ReturnType<typeof useOnboardingRecordService>;
  loadDeviceMid: () => string;
}): [boolean | null, () => void] {
  const { onboardingRecord, loadDeviceMid } = options;
  const [needsOnboarding, setNeedsOnboarding] = useState<boolean | null>(null);
  const needsOnboardingRef = useRef<boolean | null>(null);
  needsOnboardingRef.current = needsOnboarding;
  const releaseDeadlineRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!onboardingRecord) {
      setNeedsOnboarding(false);
      return;
    }
    if (needsOnboardingRef.current === null) {
      releaseDeadlineRef.current ??= Date.now() + 3000;
    }
    const deadline = releaseDeadlineRef.current;
    const timeout =
      deadline === null
        ? null
        : setTimeout(
            () => {
              if (cancelled || needsOnboardingRef.current !== null) return;
              releaseDeadlineRef.current = null;
              logger.warn("[occupation-onboarding] shouldOnboard 超时，保守判定为不引导");
              setNeedsOnboarding(false);
            },
            Math.max(0, deadline - Date.now()),
          );

    onboardingRecord
      .claimAnonymousRecord()
      .catch((cause: unknown) => {
        logger.warn("[occupation-onboarding] 认领匿名引导记录失败", { error: String(cause) });
      })
      .then(() => onboardingRecord.shouldOnboard(loadDeviceMid()))
      .then(
        (result) => {
          if (!cancelled) {
            releaseDeadlineRef.current = null;
            setNeedsOnboarding(result);
          }
        },
        (cause) => {
          logger.warn("[occupation-onboarding] shouldOnboard 检查失败，保守判定为不引导", {
            error: String(cause),
          });
          if (!cancelled) {
            releaseDeadlineRef.current = null;
            setNeedsOnboarding(false);
          }
        },
      )
      .finally(() => {
        if (timeout !== null) clearTimeout(timeout);
      });
    return () => {
      cancelled = true;
      if (timeout !== null) clearTimeout(timeout);
    };
  }, [onboardingRecord, loadDeviceMid]);

  return [
    needsOnboarding,
    () => {
      releaseDeadlineRef.current = null;
      setNeedsOnboarding(false);
    },
  ];
}
