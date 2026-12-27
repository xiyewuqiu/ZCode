import { describe, expect, it } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
} from "@zcode/contracts";
import {
  createDenyPermissionBroker,
  createManualPermissionBroker,
} from "../src/permission/broker.js";
import type { PermissionBrokerRequest } from "@zcode/contracts";

describe("ManualPermissionBroker", () => {
  it("publishes a pending request and waits for client resolution", async () => {
    const request = createRequest();
    const seenRequests: PermissionBrokerRequest[] = [];
    const broker = createManualPermissionBroker({
      onRequest: (pending) => {
        seenRequests.push(pending);
      },
    });

    const pending = broker.requestPermission(request);
    expect(seenRequests).toEqual([request]);
    expect(broker.listPendingRequests()).toEqual([request]);

    const resolved = broker.resolvePermission(request.requestId, {
      decision: "allow",
      reason: "approved",
    });

    await expect(pending).resolves.toMatchObject({
      decision: "allow",
      reason: "approved",
    });
    expect(resolved).toBe(true);
    expect(broker.listPendingRequests()).toEqual([]);
  });

  it.each(["throw", "reject"])("cleans up after onRequest fails via %s and permits retry", async (mode) => {
    const request = createRequest();
    const error = new Error("Approval client unavailable");
    let retry = false;
    const broker = createManualPermissionBroker({
      onRequest: () => {
        if (retry) return;
        if (mode === "throw") throw error;
        return Promise.reject(error);
      },
    });

    await expect(broker.requestPermission(request)).rejects.toBe(error);
    expect(broker.listPendingRequests()).toEqual([]);
    expect(broker.resolvePermission(request.requestId, { decision: "allow" })).toBe(false);

    retry = true;
    const pending = broker.requestPermission(request);
    expect(broker.resolvePermission(request.requestId, { decision: "deny" })).toBe(true);
    await expect(pending).resolves.toMatchObject({ decision: "deny" });
  });

  it("cleans up pending requests on timeout", async () => {
    const request = createRequest();
    const broker = createManualPermissionBroker();
    const pending = broker.requestPermission(request, { timeoutMs: 1 });

    await expect(pending).rejects.toMatchObject({
      type: "permission_timeout",
    });
    expect(broker.listPendingRequests()).toEqual([]);
  });

  it("cleans up pending requests on cancellation", async () => {
    const request = createRequest();
    const broker = createManualPermissionBroker();
    const abortController = new AbortController();
    const pending = broker.requestPermission(request, { signal: abortController.signal });

    abortController.abort();

    await expect(pending).rejects.toMatchObject({
      type: "tool_cancelled",
    });
    expect(broker.listPendingRequests()).toEqual([]);
  });
});

describe("DenyPermissionBroker", () => {
  it("tells the model the permission was not granted, naming the path for file writes", async () => {
    const broker = createDenyPermissionBroker();

    await expect(broker.requestPermission(createRequest())).resolves.toMatchObject({
      decision: "deny",
      reason: "ZCode requested permissions to use Bash, but you haven't granted it yet.",
    });
    for (const toolName of ["Write", "Edit"]) {
      await expect(
        broker.requestPermission({
          ...createRequest(),
          input: { file_path: "/work/notes.md", content: "x" },
          toolName,
        }),
      ).resolves.toMatchObject({
        reason:
          "ZCode requested permissions to write to /work/notes.md, but you haven't granted it yet.",
      });
    }
  });

  it("still fails a guarded request as a configuration error", async () => {
    await expect(
      createDenyPermissionBroker().requestPermission({ ...createRequest(), mode: "guarded" }),
    ).rejects.toThrow("No permission client configured for Bash");
  });
});

function createRequest(): PermissionBrokerRequest {
  const sessionId = createSessionId("permission-broker");
  const turnId = createTurnId("permission-broker");
  const traceContext = createRootTraceContext({ sessionId, turnId });

  return {
    input: { command: "touch demo.txt" },
    mode: "build",
    reason: "Full access bypasses approval",
    requestId: "perm_test",
    requestedAt: new Date(),
    riskLevel: "medium",
    ruleId: "mode.fullAccess",
    sessionId,
    sideEffectScope: "workspace",
    toolCallId: createToolCallId("broker"),
    toolName: "Bash",
    traceId: traceContext.traceId,
    turnId,
  };
}
