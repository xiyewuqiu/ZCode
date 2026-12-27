export {
  createWebSessionAttachController,
  WebSessionAttachError,
} from "./controller.js";
export {
  type WebSessionAttachClientKind,
  type WebSessionAttachController,
  type WebSessionAttachOptions,
  type WebSessionAttachPhase,
  type WebSessionAttachStateChange,
  type WebSessionAttachUrlResult,
} from "./contract.js";

const ATTACH_ID = /^[A-Za-z0-9_-]{1,256}$/u;

/** Parse only the same-origin root attach grammar; no URL or transport is accepted as input. */
export function parseWebSessionAttachUrl(input: URL | string): import("./contract.js").WebSessionAttachUrlResult {
  if (typeof input === "string" && (/^[A-Za-z][A-Za-z\d+.-]*:/u.test(input) || input.startsWith("//"))) {
    return { kind: "invalid", reason: "invalidAttachUrl" };
  }
  if (input instanceof URL && typeof globalThis.location !== "undefined" && input.origin !== globalThis.location.origin) {
    return { kind: "invalid", reason: "invalidAttachUrl" };
  }
  let url: URL;
  try {
    url = typeof input === "string" ? new URL(input, "http://zcode.invalid") : input;
  } catch {
    return { kind: "invalid", reason: "invalidAttachUrl" };
  }
  const params = url.searchParams;
  if (params.has("remote") || /^\/remote(?:\/|$)/u.test(url.pathname)) {
    return { kind: "invalid", reason: "retiredRemoteUrl" };
  }
  if (url.pathname !== "/") return { kind: "invalid", reason: "invalidAttachUrl" };
  // 修复原因（2026-12-27）：未知 query 不能借“没有 attach/mode/workspace”分支打开完整工作台，避免非法链接创建 Root 草稿或连接。
  if (params.size === 0) return { kind: "workbench" };
  const sessionId = params.get("attach");
  const workspace = params.get("workspace");
  const mode = params.get("mode");
  const valid = url.pathname === "/" && !url.hash && !url.username && !url.password &&
    !!sessionId && ATTACH_ID.test(sessionId) &&
    (mode === null || mode === "interactive") &&
    (workspace === null || (!!workspace.trim() && workspace === workspace.trim())) &&
    params.size === 1 + Number(mode !== null) + Number(workspace !== null);
  if (!valid) return { kind: "invalid", reason: "invalidAttachUrl" };
  return {
    kind: "attach",
    link: {
      sessionId,
      readOnly: mode === null,
      ...(workspace === null ? {} : { workspace }),
    },
  };
}
