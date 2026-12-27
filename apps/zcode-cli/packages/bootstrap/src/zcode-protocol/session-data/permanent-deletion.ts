import { createHash } from "node:crypto";
import { isAbsolute, win32 } from "node:path";
import { classifyLocalSessionDirectory } from "@zcode/adapters/config";
import { resolveRemoteWorkspaceExecutionPath } from "@zcode/core";
import type { SessionDeletionSnapshot, SessionId, SessionStorePort } from "@zcode/contracts";
import type { SessionDataFilesPort } from "@zcode/adapters/storage";
import {
  v4SessionDeletionParamsSchema,
  v4SessionDeletionExecuteParamsSchema,
  v4SessionDeletionPreviewBatchParamsSchema,
  type V4SessionDeletionParams,
  type V4SessionDeletionPreviewBatchParams,
  type V4SessionDeletionPreviewBatchResult,
  type V4SessionDeletionExecuteParams,
  type V4SessionDeletionPreview,
  type V4SessionDeletionResult,
} from "@zcode/shared/zcode-protocol-v4";
import { createSessionResidentPoolHost, deactivateSessionRecord } from "../session-residency.js";
import { parseParams, type ZCodeProtocolAgentServerContext } from "../server-types.js";

/** 归档永久删除的宿主端口。存储持有删除凭据，宿主提供本进程的忙闲检查、释放和索引清理。 */
export interface SessionDeletionHost {
  env?: Record<string, string | undefined>;
  store: Required<
    Pick<
      SessionStorePort,
      "inspectSessionDeletions" | "beginSessionDeletion" | "completeSessionDeletion"
    >
  >;
  files: SessionDataFilesPort;
  busy(id: string): boolean;
  loaded?(id: string): boolean;
  release(id: string): Promise<void>;
  forget(id: string): void;
}

type SessionDataFile = Awaited<
  ReturnType<NonNullable<SessionDataFilesPort["listSessionFiles"]>>
>[number];
type InspectOutcome =
  | { snapshot: SessionDeletionSnapshot; preview: V4SessionDeletionPreview; scan: boolean }
  | { error: unknown };

// 只有确认未准入时才允许 Host 撤销预留；已有删除凭据时，身份不符不能证明没有发生删除。
class DeletionIdentityMismatch extends Error {
  constructor(readonly hasReceipt: boolean) {
    super("session-data.identity-mismatch");
  }
}

async function verifyDeletionOwner(
  host: SessionDeletionHost,
  snapshot: SessionDeletionSnapshot,
  params: V4SessionDeletionParams,
) {
  const mismatch = () => new DeletionIdentityMismatch(snapshot.deleting || snapshot.completed);
  const stored = snapshot.ownerProjectPath ?? snapshot.workspacePath;
  const identity = params.workspace.workspaceIdentity;
  if (!stored || (snapshot.workspaceIdentity ?? "") !== (identity ?? "")) throw mismatch();
  const asExecutionPath = (path: string) =>
    identity ? resolveRemoteWorkspaceExecutionPath(path) : path;
  const directory = asExecutionPath(stored);
  const workspacePath = asExecutionPath(params.workspace.workspacePath);
  const absolute = process.platform === "win32" ? win32.isAbsolute : isAbsolute;
  if (!absolute(directory) || !absolute(workspacePath)) throw mismatch();
  if (directory === workspacePath) return;
  const relation = await classifyLocalSessionDirectory({ directory, workspacePath, env: host.env });
  if (relation !== "same" && (snapshot.ownerProjectPath || relation !== "worktree"))
    throw mismatch();
}

function buildPreview(
  host: SessionDeletionHost,
  params: V4SessionDeletionParams,
  snapshot: SessionDeletionSnapshot,
  files: Array<SessionDataFile & { sessionId: string }>,
): V4SessionDeletionPreview {
  const retainedArtifacts = snapshot.references.flatMap((ref) => {
    const matched = files.filter(
      (file) =>
        file.sessionId === ref.sessionId &&
        file.kind === "artifact" &&
        file.name.includes(ref.artifactId),
    );
    return matched.length
      ? matched.map((file) => ({ ...ref, fileName: file.name }))
      : [{ ...ref, fileName: ref.artifactId }];
  });
  const blockedReason =
    snapshot.foreignRuntime || snapshot.localRuntimeIds.some((id) => host.loaded?.(id) === false)
      ? ("in-use" as const)
      : snapshot.pendingWork || snapshot.sessionIds.some((id) => host.busy(id))
        ? ("running" as const)
        : !snapshot.sessionIds.length
          ? ("not-found" as const)
          : undefined;
  return {
    sessionId: params.sessionId,
    revision: createHash("sha256")
      .update(
        JSON.stringify([
          snapshot.revision,
          files.map((f) => [f.relativePath, f.bytes]),
          blockedReason,
        ]),
      )
      .digest("hex"),
    sessionIds: snapshot.sessionIds,
    forks: snapshot.forks,
    retainedArtifacts,
    deletedFiles: files.filter(
      (file) =>
        !retainedArtifacts.some(
          (ref) =>
            ref.sessionId === file.sessionId &&
            ref.fileName === file.name &&
            file.kind === "artifact",
        ),
    ).length,
    blockedReason,
    incomplete: snapshot.deleting,
    completed: snapshot.completed,
  };
}

/**
 * 一批根的预检，结果按入参顺序；单项失败只记在该项。
 *
 * 修复原因：逐根预检会反复扫描引用表。先批量取会话树，再仅为含产物的根批量查引用。
 * 执行时沿用相同的扫描判定，传给写锁内的复检，避免前后修订号口径不一致。
 */
async function inspectMany(
  host: SessionDeletionHost,
  items: readonly V4SessionDeletionParams[],
): Promise<InspectOutcome[]> {
  const listSessionFiles = host.files.listSessionFiles;
  if (!listSessionFiles) throw new Error("session-data.unavailable");
  const listed = new Map<string, Promise<SessionDataFile[]>>();
  const filesOf = (id: string) => {
    let files = listed.get(id);
    if (!files) {
      files = listSessionFiles(id);
      // 失败的列举仍由读取该项的调用记为单项错误，这里只避免未处理的拒绝。
      files.catch(() => undefined);
      listed.set(id, files);
    }
    return files;
  };
  const outcomes: InspectOutcome[] = [];
  const scan = items.map(() => false);
  let pending = items.map((_, index) => index);
  for (let round = 0; pending.length; round++) {
    const target = (index: number) => ({
      sessionId: items[index]!.sessionId as SessionId,
      scanArtifactReferences: scan[index],
    });
    let snapshots: Array<SessionDeletionSnapshot | { error: unknown }>;
    try {
      snapshots = await host.store.inspectSessionDeletions(pending.map(target));
    } catch (batchError) {
      // 单个根的存储异常（如删除凭据 JSON 损坏）不能拖累同批其他根：
      // 整批失败时逐根重查，只把仍失败的根记为单项错误。
      if (pending.length === 1) snapshots = [{ error: batchError }];
      else {
        snapshots = [];
        for (const index of pending)
          snapshots.push(
            await host.store.inspectSessionDeletions([target(index)]).then(
              ([snapshot]) => snapshot!,
              (error: unknown) => ({ error }),
            ),
          );
      }
    }
    const next: number[] = [];
    for (const [position, index] of pending.entries()) {
      const params = items[index]!;
      const entry = snapshots[position]!;
      if ("error" in entry) {
        outcomes[index] = { error: entry.error };
        continue;
      }
      const snapshot = entry;
      try {
        if (snapshot.sessionIds.length || snapshot.deleting || snapshot.completed)
          await verifyDeletionOwner(host, snapshot, params);
        const files: Array<SessionDataFile & { sessionId: string }> = [];
        for (const sessionId of snapshot.sessionIds)
          for (const file of await filesOf(sessionId)) files.push({ ...file, sessionId });
        // 只重查一轮：第二轮时 owned tree 又变了，revision 会不同，执行时按 changed 拒绝。
        if (round === 0 && files.some((file) => file.kind === "artifact")) {
          scan[index] = true;
          next.push(index);
          continue;
        }
        outcomes[index] = {
          snapshot,
          preview: buildPreview(host, params, snapshot, files),
          scan: scan[index]!,
        };
      } catch (error) {
        outcomes[index] = { error };
      }
    }
    pending = next;
  }
  return outcomes;
}
async function inspect(host: SessionDeletionHost, params: V4SessionDeletionParams) {
  const outcome = (await inspectMany(host, [params]))[0]!;
  if ("error" in outcome) throw outcome.error;
  return outcome;
}
function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string")
    return error.code || "session-data.unavailable";
  return (error instanceof Error && error.message) || "session-data.unavailable";
}
/** 只读预览一个根，归属或存储异常直接抛出。 */
export async function previewSessionDeletionWith(
  host: SessionDeletionHost,
  params: V4SessionDeletionParams,
): Promise<V4SessionDeletionPreview> {
  return (await inspect(host, params)).preview;
}
/** 按输入顺序返回预览，单项检查失败转换为该项的错误码。 */
export async function previewSessionDeletionsWith(
  host: SessionDeletionHost,
  params: V4SessionDeletionPreviewBatchParams,
): Promise<V4SessionDeletionPreviewBatchResult> {
  return {
    results: (await inspectMany(host, params.items)).map((outcome) =>
      "error" in outcome
        ? { error: { code: errorCode(outcome.error) } }
        : { preview: outcome.preview },
    ),
  };
}
/** 首次删除核对预览，重试沿用持久凭据；不能把准入后的清理失败当作未执行。 */
export async function executeSessionDeletionWith(
  host: SessionDeletionHost,
  params: V4SessionDeletionExecuteParams,
): Promise<V4SessionDeletionResult> {
  const [outcome] = await inspectMany(host, [params]);
  if (!outcome) throw new Error("session-data.unavailable");
  if ("error" in outcome) {
    if (outcome.error instanceof DeletionIdentityMismatch && !outcome.error.hasReceipt)
      return {
        sessionId: params.sessionId,
        status: "blocked",
        reason: "identity-mismatch",
        sessionIds: [],
        retainedArtifacts: 0,
      };
    throw outcome.error;
  }
  const { snapshot, preview, scan } = outcome;
  const result = {
    sessionId: params.sessionId,
    sessionIds: preview.sessionIds,
    retainedArtifacts: preview.retainedArtifacts.length,
  };
  if (snapshot.completed) return { ...result, status: "deleted" };
  const notReady = snapshot.deleting ? "incomplete" : "blocked";
  if (preview.blockedReason) return { ...result, status: notReady, reason: preview.blockedReason };
  if (!snapshot.deleting && preview.revision !== params.revision)
    return { ...result, status: "blocked", reason: "changed" };
  // 文件检查跨 await；准入前同步再次检查 runtime，持久屏障提交后所有新命令都会被拒绝。
  if (snapshot.sessionIds.some((id) => host.busy(id)))
    return { ...result, status: notReady, reason: "running" };
  let admitted = snapshot.deleting;
  try {
    await host.store.beginSessionDeletion(
      params.sessionId as SessionId,
      snapshot.revision,
      params.operationId,
      preview.retainedArtifacts.map((ref) => ({
        sessionId: ref.sessionId as SessionId,
        artifactId: ref.artifactId,
      })),
      {
        scanArtifactReferences: scan,
        verifiedProjectPath: params.workspace.workspaceIdentity
          ? resolveRemoteWorkspaceExecutionPath(params.workspace.workspacePath)
          : params.workspace.workspacePath,
      },
    );
    admitted = true;
    for (const id of snapshot.sessionIds) await host.release(id);
    for (const id of snapshot.sessionIds)
      await host.files.removeSession(
        id,
        preview.retainedArtifacts
          .filter((ref) => ref.sessionId === id)
          .map((ref) => ref.artifactId),
      );
    await host.store.completeSessionDeletion(params.sessionId as SessionId);
    for (const id of snapshot.sessionIds) host.forget(id);
    return { ...result, status: "deleted" };
  } catch (error) {
    const reason =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "unavailable";
    return { ...result, status: admitted ? "incomplete" : "blocked", reason };
  }
}
function hostFromContext(context: ZCodeProtocolAgentServerContext): SessionDeletionHost {
  const store = context.deps.sessionStore;
  const files = context.deps.sessionDataFiles;
  if (
    !store?.inspectSessionDeletions ||
    !store.beginSessionDeletion ||
    !store.completeSessionDeletion ||
    !files
  )
    throw new Error("session-data.unavailable");
  const pool = createSessionResidentPoolHost(context);
  return {
    store: {
      inspectSessionDeletions: store.inspectSessionDeletions.bind(store),
      beginSessionDeletion: store.beginSessionDeletion.bind(store),
      completeSessionDeletion: store.completeSessionDeletion.bind(store),
    },
    env: context.deps.env,
    files,
    loaded: (id) => context.sessions.has(id),
    busy(id) {
      if (context.sessionCreationIds?.has(id) || (context.sessionRequestCounts?.get(id) ?? 0) > 0)
        return true;
      const facts = pool.readResidencyFacts(id);
      return Boolean(
        facts &&
        (facts.hasResidencyBlockingWork || facts.hasPendingInteractions || facts.hasQueuedCommands),
      );
    },
    release: (id) => deactivateSessionRecord(context, id),
    forget: (id) => context.v4Gateway?.forgetIndexedSession(id),
  };
}
export async function previewSessionDeletion(
  context: ZCodeProtocolAgentServerContext,
  raw: unknown,
) {
  return previewSessionDeletionWith(
    hostFromContext(context),
    parseParams(v4SessionDeletionParamsSchema, raw),
  );
}
export async function previewSessionDeletions(
  context: ZCodeProtocolAgentServerContext,
  raw: unknown,
) {
  return previewSessionDeletionsWith(
    hostFromContext(context),
    parseParams(v4SessionDeletionPreviewBatchParamsSchema, raw),
  );
}
export async function executeSessionDeletion(
  context: ZCodeProtocolAgentServerContext,
  raw: unknown,
) {
  const result = await executeSessionDeletionWith(
    hostFromContext(context),
    parseParams(v4SessionDeletionExecuteParamsSchema, raw),
  );
  context.logger?.info("Session permanent deletion", {
    event: "session.permanent_delete",
    status: result.status === "deleted" ? "completed" : "failed",
    deletionStatus: result.status,
    retainedArtifacts: result.retainedArtifacts,
  });
  return result;
}
