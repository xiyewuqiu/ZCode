import { useEffect, useMemo, useRef } from "react";
import type { IZCodeAgentService } from "@zcode/services";
import type { DynamicWorkflowMode } from "@zcode/shared";
import {
  useDynamicWorkflowAvailabilityStore,
  type DynamicWorkflowAvailabilitySnapshot,
} from "@/store/dynamicWorkflowAvailabilityStore.js";

export function useDynamicWorkflowAvailability(): DynamicWorkflowAvailabilitySnapshot {
  const status = useDynamicWorkflowAvailabilityStore((state) => state.status);
  const enabled = useDynamicWorkflowAvailabilityStore((state) => state.enabled);
  const config = useDynamicWorkflowAvailabilityStore((state) => state.config);
  return useMemo(() => ({ status, enabled, config }), [status, enabled, config]);
}

export function useDynamicWorkflowUserModeSync(params: {
  settingsLoaded: boolean;
  userMode?: DynamicWorkflowMode;
  zcodeAgentService: Pick<IZCodeAgentService, "syncDynamicWorkflowUserMode">;
}): void {
  const { settingsLoaded, userMode, zcodeAgentService } = params;
  const setUserMode = useDynamicWorkflowAvailabilityStore((state) => state.setUserMode);
  const previousModeRef = useRef<DynamicWorkflowMode | undefined>(undefined);
  const hasSyncedOnceRef = useRef(false);

  useEffect(() => {
    if (!settingsLoaded) return;
    setUserMode(userMode);

    if (hasSyncedOnceRef.current && previousModeRef.current === userMode) {
      return;
    }

    let cancelled = false;
    const sync = async () => {
      try {
        await zcodeAgentService.syncDynamicWorkflowUserMode(userMode ? { mode: userMode } : {});
        if (!cancelled) {
          hasSyncedOnceRef.current = true;
          previousModeRef.current = userMode;
        }
      } catch {
        // Keep previous ref unset so the next change or retry can sync again.
      }
    };
    void sync();

    return () => {
      cancelled = true;
    };
  }, [setUserMode, settingsLoaded, userMode, zcodeAgentService]);
}
