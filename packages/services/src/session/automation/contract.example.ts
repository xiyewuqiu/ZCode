import type { RunIdentity } from "./contract.js";

// 同一个触发点的退避重试沿用 runId，前一尝试的回执不能替新尝试结算。
export const firstAttempt: RunIdentity = {
  automationId: "automation-example",
  workspaceKey: "/workspace/example",
  trigger: "schedule",
  scheduledAt: 1_800_000_000_000,
  runId: "automation-example:1800000000000",
  expectedAttempt: 0,
};

export const retryAttempt: RunIdentity = { ...firstAttempt, expectedAttempt: 1 };
