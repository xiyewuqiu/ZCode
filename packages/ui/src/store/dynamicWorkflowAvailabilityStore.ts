import { create } from "zustand";
import {
  applyDynamicWorkflowUserMode,
  createDynamicWorkflowClientConfig,
  DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE,
  type DynamicWorkflowClientConfig,
  type DynamicWorkflowMode,
} from "@zcode/shared";

export type DynamicWorkflowAvailabilityStatus = "loading" | "ready";

export interface DynamicWorkflowAvailabilitySnapshot {
  readonly status: DynamicWorkflowAvailabilityStatus;
  readonly enabled: boolean;
  readonly config: DynamicWorkflowClientConfig | null;
}

interface DynamicWorkflowAvailabilityState extends DynamicWorkflowAvailabilitySnapshot {
  setUserMode(userMode?: DynamicWorkflowMode): void;
}

const BASE_DYNAMIC_WORKFLOW_CONFIG = createDynamicWorkflowClientConfig(
  DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE,
  "default",
);

function buildLocalSnapshot(userMode?: DynamicWorkflowMode): DynamicWorkflowAvailabilitySnapshot {
  const config = applyDynamicWorkflowUserMode(BASE_DYNAMIC_WORKFLOW_CONFIG, userMode);
  return {
    status: "ready",
    enabled: config.enabled,
    config,
  };
}

export const useDynamicWorkflowAvailabilityStore = create<DynamicWorkflowAvailabilityState>(
  (set) => ({
    ...buildLocalSnapshot(),

    setUserMode(userMode): void {
      set(buildLocalSnapshot(userMode));
    },
  }),
);
