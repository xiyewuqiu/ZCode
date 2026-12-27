import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  SESSION_TASK_TYPES,
  type ClaimLegacySessionWorkspaceInput,
  type CreateSessionInput,
  type FileDiff,
  type ListSessionsInput,
  type RepairLegacyRemoteSessionWorkspaceInput,
  type RepairRemoteSessionPathsInput,
  type SessionId,
  type SessionInfo,
  type SessionRevert,
  type UpdateSessionInput,
  type SessionTaskType,
  type SessionDeletionSnapshot,
  type SessionDeletionReference,
} from "@zcode/contracts";
import { decodeSessionRow } from "../codecs.js";
import { encodeJson } from "../json.js";
import type { SessionRow } from "../rows.js";

export function createSession(db: DatabaseSync, input: CreateSessionInput): SessionInfo {
  assertSessionWritable(db, input.id);
  const now = Date.now();
  const timeCreated = input.time?.created ?? now;
  const timeUpdated = input.time?.updated ?? timeCreated;

  db.prepare(
    `
      insert into session (
        id, project_id, workspace_id, parent_id, trace_id, task_type, slug, directory, path,
        title, title_source, title_message_id, version,
        share_url, summary_additions, summary_deletions, summary_files, summary_diffs,
        revert, permission, time_created, time_updated, time_title_updated,
        time_compacting, owner_project_path
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, null, null, null, ?, ?, ?, ?, null, ?)
      on conflict(id) do update set
        project_id = excluded.project_id,
        owner_project_path = coalesce(session.owner_project_path, excluded.owner_project_path),
        workspace_id = excluded.workspace_id,
        parent_id = excluded.parent_id,
        trace_id = coalesce(session.trace_id, excluded.trace_id),
        task_type = excluded.task_type,
        slug = excluded.slug,
        directory = excluded.directory,
        path = excluded.path,
        title = excluded.title,
        title_source = excluded.title_source,
        title_message_id = excluded.title_message_id,
        version = excluded.version,
        share_url = excluded.share_url,
        permission = coalesce(excluded.permission, session.permission),
        time_title_updated = excluded.time_title_updated,
        time_updated = excluded.time_updated
      `,
  ).run(
    input.id,
    input.projectID,
    input.workspaceID ?? null,
    input.parentID ?? null,
    input.traceID ?? null,
    input.taskType ?? "interactive",
    input.slug,
    input.directory,
    input.path ?? null,
    input.title,
    input.titleSource ?? "first_input",
    input.titleMessageID ?? null,
    input.version,
    input.shareURL ?? null,
    encodeJson(input.permission),
    timeCreated,
    timeUpdated,
    input.titleSource || input.titleMessageID ? timeUpdated : null,
    input.ownerProjectPath ?? null,
  );

  return mustGetSession(db, input.id);
}

export function updateSession(db: DatabaseSync, input: UpdateSessionInput): SessionInfo {
  assertSessionWritable(db, input.id);
  const fields: string[] = [];
  const values: SQLInputValue[] = [];
  const set = (column: string, value: SQLInputValue | undefined) => {
    if (value === undefined) return;
    fields.push(`${column} = ?`);
    values.push(value);
  };
  // Bug 根因：先读整行再 await 会用旧快照覆盖并发标题、权限和结果；只更新本次输入拥有的列。
  set("directory", input.directory);
  set("path", input.path);
  set("title", input.title);
  set("title_source", input.titleSource);
  set("title_message_id", input.titleMessageID);
  set("share_url", input.shareURL);
  set("last_outcome", input.lastOutcome);
  if (input.summary !== undefined) {
    set("summary_additions", input.summary?.additions ?? null);
    set("summary_deletions", input.summary?.deletions ?? null);
    set("summary_files", input.summary?.files ?? null);
    set("summary_diffs", encodeJson(input.summary?.diffs));
  }
  if (input.revert !== undefined) set("revert", encodeJson(input.revert));
  if (input.permission !== undefined) set("permission", encodeJson(input.permission));
  set("time_compacting", input.timeCompacting);
  if (
    input.title !== undefined ||
    input.titleSource !== undefined ||
    input.titleMessageID !== undefined
  ) {
    set("time_title_updated", Date.now());
  }
  // 标题及组织态不代表会话活动；活动时间只由消息/终态显式提交，且禁止回退。
  if (input.timeUpdated !== undefined) {
    fields.push("time_updated = max(time_updated, ?)");
    values.push(input.timeUpdated);
  }
  if (fields.length) {
    values.push(input.id);
    const sources = input.title !== undefined ? input.expectedTitleSources : undefined;
    const guard = sources?.length
      ? ` and coalesce(title_source, 'first_input') in (${sources.map(() => "?").join(",")})`
      : "";
    if (sources?.length) values.push(...sources);
    db.prepare(`update session set ${fields.join(",")} where id=?${guard}`).run(...values);
  }
  return mustGetSession(db, input.id);
}

export function softDeleteSession(
  db: DatabaseSync,
  sessionID: SessionId,
  timeDeleted: number,
): void {
  assertSessionWritable(db, sessionID);
  // 软删除保持幂等，并保留 message/part 及活动时间；旧 create/upsert 不能清除此字段。
  db.prepare("update session set time_deleted = coalesce(time_deleted, ?) where id = ?").run(
    timeDeleted,
    sessionID,
  );
}

/**
 * 只沿「附属会话」展开后代：subagent / workflow / 侧边问答的子会话随父会话存在。
 * fork 的 parent_id 也指向源会话，但它是用户可见的独立任务（可能已归入别的项目），
 * 删除源会话时绝不能连带删除；interactive / workflow_parent 同理不展开。
 */
const OWNED_CHILD_TASK_TYPES: readonly SessionTaskType[] = [
  "selection_side_chat",
  "workflow_child",
  "subagent_child",
  "nested_workflow_child",
];
const SQL_ID_CHUNK = 400;

function chunked<T>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += SQL_ID_CHUNK)
    chunks.push(items.slice(index, index + SQL_ID_CHUNK));
  return chunks;
}

/** 每个根会话 → 根自身与全部附属后代；根不存在时返回空数组。 */
export function listOwnedSessionTrees(
  db: DatabaseSync,
  sessionIDs: readonly SessionId[],
): Map<SessionId, SessionId[]> {
  const exists = db.prepare(
    "select 1 from session where id = ? and not exists(select 1 from session_purge where session_id = ?)",
  );
  const children = db.prepare(
    `select s.id from session s where s.parent_id = ? and s.task_type in (${OWNED_CHILD_TASK_TYPES.map(() => "?").join(",")})
       and not exists(select 1 from session_purge p where p.session_id = s.id)
     union select l.child_session_id as id from session_task_link l
       join session s on s.id = l.child_session_id
       where l.parent_session_id = ?
         and not exists(select 1 from session_purge p where p.session_id = s.id)`,
  );
  const trees = new Map<SessionId, SessionId[]>();
  for (const root of sessionIDs) {
    if (!exists.get(root, root)) {
      trees.set(root, []);
      continue;
    }
    const seen = new Set<SessionId>([root]);
    const queue = [root];
    while (queue.length) {
      const current = queue.shift()!;
      for (const row of children.all(current, ...OWNED_CHILD_TASK_TYPES, current) as Array<{
        id: SessionId;
      }>) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        queue.push(row.id);
      }
    }
    trees.set(root, [...seen]);
  }
  return trees;
}

const ARTIFACT_URI_SCHEME = "zcode-artifact://";
const ARTIFACT_URI_SESSION = /zcode-artifact:\/\/([^/"\\\s]+)\//g;

/**
 * 每个目标会话 → 仍引用其附件（`zcode-artifact://<目标>/…`）的其他未删除会话。
 * fork、回退与工作流转录按值复制 part，URI 仍指向源会话的附件目录；按 part 内容判定，
 * 不依赖 fork 谱系，任何复制路径都能覆盖。只在彻底删除时调用，一次全表扫描可接受。
 */
export function listArtifactReferrers(
  db: DatabaseSync,
  sessionIDs: readonly SessionId[],
): Map<SessionId, SessionId[]> {
  const targets = new Set<string>(sessionIDs);
  const referrers = new Map<SessionId, Set<SessionId>>();
  if (!targets.size) return new Map();
  const rows = db
    .prepare(
      `select p.session_id, p.data from part p join session s on s.id = p.session_id
       where s.time_deleted is null
         and not exists(select 1 from session_purge purge where purge.session_id = s.id)
         and instr(p.data, ?) > 0`,
    )
    .iterate(ARTIFACT_URI_SCHEME) as Iterable<{ session_id: SessionId; data: string }>;
  for (const row of rows) {
    for (const match of row.data.matchAll(ARTIFACT_URI_SESSION)) {
      const target = decodeURIComponent(match[1]!) as SessionId;
      if (target === row.session_id || !targets.has(target)) continue;
      referrers.set(target, (referrers.get(target) ?? new Set()).add(row.session_id));
    }
  }
  return new Map([...referrers].map(([target, ids]) => [target, [...ids]]));
}

/**
 * 彻底删除会话及其附属后代的全部行。message/part/todo/usage 等经外键级联；
 * input_history、dwf_run、workflow_run 对 session 没有级联外键，必须显式删除，否则留下孤儿行。
 * 调用方负责先删除会话文件：文件失败时不调用本函数，下次重试仍能按会话找到它们。
 */
export function purgeSessions(
  db: DatabaseSync,
  sessionIDs: readonly SessionId[],
  deleteJournal?: (id: SessionId) => void,
): void {
  db.exec("pragma foreign_keys = on");
  withSessionWriteTransaction(db, () => {
    // 锁外展开会漏掉并发创建的附属会话；已进入 deleting 的树只能由 complete 按凭据清理。
    const trees = listOwnedSessionTrees(db, sessionIDs);
    const roots = new Map<SessionId, SessionId>();
    for (const [root, tree] of trees)
      for (const id of tree) if (!roots.has(id)) roots.set(id, root);
    const ids = [...roots.keys()];
    // 低层 purge 没有准入后的空闲释放阶段，必须等整树交还预留，不能先删除胜者的日志。
    assertRuntimeAvailable(db, ids);
    const insertReceipt = db.prepare(
      `insert into session_purge(
        session_id,root_id,operation_id,retained_artifacts,workspace_path,workspace_identity,state,owner_project_path
      ) select id,?,?,'[]',directory,workspace_id,'deleted',owner_project_path from session where id=?`,
    );
    for (const [id, root] of roots) {
      const result = insertReceipt.run(root, `legacy-purge:${root}`, id);
      if (result.changes !== 1) throw new Error("Session purge receipt was not recorded");
    }
    purgeSessionRows(db, ids);
  });
  // 文件删除不随 SQL 回滚。低层 purge 没有预先提交的 deleting 屏障，必须先提交终态，
  // 否则提交失败会留下有水位却丢失日志的可见会话。重试只认本根已提交的终态凭据。
  if (!deleteJournal) return;
  for (const chunk of chunked([...new Set(sessionIDs)])) {
    const rows = db.prepare(
      `select session_id from session_purge where state='deleted' and root_id in (${chunk.map(() => "?").join(",")})`,
    ).all(...chunk) as Array<{ session_id: SessionId }>;
    for (const row of rows) deleteJournal(row.session_id);
  }
}

function purgeSessionRows(db: DatabaseSync, ids: readonly SessionId[]): void {
  for (const chunk of chunked(ids)) {
    const marks = chunk.map(() => "?").join(",");
    // part 仅按 message_id 级联；历史错绑会误删别的会话，或给本树留下悬挂分片。
    if (db.prepare(`select 1 from message m join part p on p.message_id=m.id
        where m.session_id in (${marks}) and p.session_id<>m.session_id
        union all select 1 from part p left join message m on m.id=p.message_id
        where p.session_id in (${marks}) and m.session_id is not p.session_id limit 1`)
      .get(...chunk, ...chunk)) {
      throw new Error("Session purge part owner mismatch");
    }
    db.prepare(`delete from input_history where session_id in (${marks})`).run(...chunk);
    db.prepare(`delete from dwf_run where parent_session_id in (${marks})`).run(...chunk);
    db.prepare(`delete from workflow_run where parent_session_id in (${marks})`).run(...chunk);
    db.prepare(`delete from session_runtime_presence where session_id in (${marks})`).run(...chunk);
    // local_setting 没有会话级联外键；仅移除本树的投影水位，不碰用户设置和独立 fork。
    db.prepare(
      `delete from local_setting where scope='session' and namespace='session-journal'
       and key='projection' and scope_id in (${marks})`,
    ).run(...chunk);
    db.prepare(`delete from session where id in (${marks})`).run(...chunk);
  }
}

function withSessionWriteTransaction(db: DatabaseSync, write: () => void): void {
  db.exec("begin immediate");
  try {
    write();
    db.exec("commit");
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
}

export function getSession(db: DatabaseSync, sessionID: SessionId): SessionInfo | null {
  // 分开读墓碑和正文会在两个语句之间漏过并发删除准入。
  const row = db.prepare(`select * from session where id = ?
    and not exists(select 1 from session_purge where session_id=session.id)`).get(sessionID) as
    | SessionRow
    | undefined;
  return row ? decodeSessionRow(row) : null;
}

export async function listSessions(
  db: DatabaseSync,
  input: ListSessionsInput = {},
): Promise<SessionInfo[]> {
  const clauses: string[] = [
    "time_deleted is null",
    "not exists(select 1 from session_purge where session_id=session.id)",
  ];
  const values: SQLInputValue[] = [];

  if (input.projectID) {
    clauses.push("project_id = ?");
    values.push(input.projectID);
  }

  if (input.workspaceID !== undefined) {
    if (input.workspaceID === null) {
      clauses.push("workspace_id is null");
    } else {
      clauses.push("workspace_id = ?");
      values.push(input.workspaceID);
    }
  }

  if (input.directory) {
    clauses.push("directory = ?");
    values.push(input.directory);
  }

  if (input.path !== undefined) {
    if (input.path.length === 0) {
      clauses.push("(path is null or path = '')");
    } else {
      clauses.push("(path = ? or path like ?)");
      values.push(input.path, `${input.path}/%`);
    }
  }

  if (input.roots) {
    clauses.push("parent_id is null");
  }

  const taskTypes = normalizeSessionTaskTypes(input.taskTypes);
  if (taskTypes.length > 0) {
    clauses.push(`task_type in (${taskTypes.map(() => "?").join(", ")})`);
    values.push(...taskTypes);
  }

  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const limitValue = input.limit && input.limit > 0 ? input.limit : undefined;
  const limit = limitValue === undefined ? "" : " limit ?";
  if (limitValue !== undefined) {
    values.push(limitValue);
  }
  const rows = db
    .prepare(`select * from session ${where} order by time_updated desc, id desc${limit}`)
    .all(...values) as unknown as SessionRow[];
  return rows.map(decodeSessionRow);
}

export function legacySessionWorkspaceClaimTargets(
  db: DatabaseSync,
  input: ClaimLegacySessionWorkspaceInput,
): SessionId[] {
  const sessionIDs = [...new Set(input.sessionIDs)];
  if (sessionIDs.length === 0) return [];
  const rows = db
    .prepare(
      `select id from session
       where workspace_id is null
         and directory = ?
         and not exists(select 1 from session_purge where session_id=session.id)
         and id in (${sessionIDs.map(() => "?").join(", ")})`,
    )
    .all(input.directory, ...sessionIDs) as Array<{ id: SessionId }>;
  return rows.map((row) => row.id);
}

export function claimLegacySessionWorkspace(
  db: DatabaseSync,
  input: ClaimLegacySessionWorkspaceInput,
): number {
  const sessionIDs = [...new Set(input.sessionIDs)];
  if (sessionIDs.length === 0) return 0;
  // 3.3.6 的 SSH/WSL session 没有 workspace_id，3.4 sessions-index 又按完整
  // identity 严格查询，升级后历史任务全部不可见。这里只认 host tasks-index 给出的精确
  // taskId allowlist，并叠加实际目录和 NULL identity，不能退化成按路径批量认领。
  const result = db
    .prepare(
      `update session
       set workspace_id = ?
       where workspace_id is null
         and directory = ?
         and not exists(select 1 from session_purge where session_id=session.id)
         and id in (${sessionIDs.map(() => "?").join(", ")})`,
    )
    .run(input.workspaceID, input.directory, ...sessionIDs);
  return Number(result.changes);
}

export function repairLegacyRemoteSessionWorkspace(
  db: DatabaseSync,
  input: RepairLegacyRemoteSessionWorkspaceInput,
): boolean {
  // 3.4.2 把 WSL identity 当成执行路径，生产路径还可能先被 path.resolve
  // 拼到真实 cwd 后落库。只按单 session 和完整旧目录精确迁移，禁止模糊搜索或批量认领。
  const result = db
    .prepare(
      `update session
       set project_id = ?, workspace_id = ?, directory = ?, path = ?
       where id = ?
         and workspace_id is null
         and directory = ?
         and (path is null or path = ?)`,
    )
    .run(
      input.projectID,
      input.workspaceID,
      input.workspacePath,
      input.workspacePath,
      input.sessionID,
      input.legacyWorkspaceDirectory,
      input.legacyWorkspaceDirectory,
    );
  return Number(result.changes) === 1;
}

export function repairRemoteSessionPaths(
  db: DatabaseSync,
  input: RepairRemoteSessionPathsInput,
): boolean {
  // 路径自愈曾复用全字段 updateSession，把读取快照中的标题、权限、回滚和
  // 归档状态覆盖到并发新值上。维护性迁移只能拥有路径字段，并用旧路径做 CAS。
  const result = db
    .prepare(
      `update session
       set directory = ?, path = ?, time_updated = max(time_updated, ?)
       where id = ?
         and workspace_id = ?
         and directory = ?
         and ((? is null and path is null) or path = ?)`,
    )
    .run(
      input.directory,
      input.path,
      input.timeUpdated,
      input.sessionID,
      input.workspaceID,
      input.expectedDirectory,
      input.expectedPath,
      input.expectedPath,
    );
  return Number(result.changes) === 1;
}

export async function setRevert(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  },
): Promise<void> {
  await updateSession(db, {
    id: input.sessionID,
    revert: input.revert,
    summary: input.summary
      ? {
          additions: input.summary.additions,
          deletions: input.summary.deletions,
          files: input.summary.files,
          diffs: input.summary.diffs,
        }
      : undefined,
  });
}

export async function clearRevert(db: DatabaseSync, sessionID: SessionId): Promise<void> {
  await updateSession(db, {
    id: sessionID,
    revert: null,
    summary: null,
  });
}

export function isSessionPermanentlyDeleted(db: DatabaseSync, sessionID: SessionId): boolean {
  return Boolean(
    db.prepare("select 1 from session_purge where session_id=?").get(sessionID),
  );
}

/** 删除墓碑覆盖所有 repository 写入口；不能把已完成删除当作空会话重建。 */
export function assertSessionWritable(db: DatabaseSync, sessionID: SessionId): void {
  if (isSessionPermanentlyDeleted(db, sessionID)) throw new Error("session-data.deleting");
}

export function readInSnapshot<T>(db: DatabaseSync, read: () => T): T {
  const ownsTransaction = !db.isTransaction;
  if (ownsTransaction) db.exec("begin");
  try {
    const result = read();
    if (ownsTransaction) db.exec("commit");
    return result;
  } catch (error) {
    if (ownsTransaction && db.isTransaction) db.exec("rollback");
    throw error;
  }
}

export function touchSession(db: DatabaseSync, sessionID: SessionId, timeUpdated: number): void {
  assertSessionWritable(db, sessionID);
  db.prepare("update session set time_updated = max(time_updated, ?) where id = ?").run(
    timeUpdated,
    sessionID,
  );
}

function normalizeSessionTaskTypes(taskTypes: readonly SessionTaskType[] | undefined): string[] {
  if (!taskTypes || taskTypes.length === 0) return [];
  const valid = new Set<string>(SESSION_TASK_TYPES);
  return [...new Set(taskTypes.filter((taskType) => valid.has(taskType)))];
}

function mustGetSession(db: DatabaseSync, sessionID: SessionId): SessionInfo {
  const session = getSession(db, sessionID);
  if (!session) {
    throw new Error(`Session not found after write: ${sessionID}`);
  }
  return session;
}

/** 单个根的删除预检目标。 */
export interface SessionDeletionInspectTarget {
  root: SessionId;
  /**
   * false 表示调用方已确认该根的 owned tree 没有任何 artifact 文件，可以跳过引用扫描；
   * 删除凭据里仍有保留附件时照样扫描。缺省为 true（保守扫描）。
   */
  scanArtifactReferences?: boolean;
}

/** 引用可能藏在旧分支、输入队列、工具结果或工作流元数据，不能只按 fork 谱系查。 */
function artifactReferenceQueries(): string[] {
  const sources = [
    ["part", "session_id", "data"],
    ["message", "session_id", "data"],
    ["session_input", "session_id", "payload"],
    ["session_entry", "session_id", "data"],
    ["session", "id", "revert"],
    ["input_history", "session_id", "attachments"],
  ] as const;
  const queries: string[] = sources.map(
    ([table, id, data]) =>
      `select t.${id} as session_id,t.${data} as body,s.title from ${table} t join session s on s.id=t.${id} where s.time_deleted is null and instr(t.${data}, 'zcode-artifact://')>0`,
  );
  // 工作流 journal 里的产物不一定进入消息 part，必须沿 run 的会话归属检查。
  for (const [table, owner, columns] of [
    ["dwf_run", null, ["args_json", "result_json", "failure_json"]],
    ["workflow_run", null, ["args_json", "stats_json", "failure_json"]],
    ["dwf_node", "dwf_run", ["input_json", "result_json", "error_json"]],
    ["dwf_event", "dwf_run", ["payload_json"]],
    ["dwf_actor", "dwf_run", ["persona_json"]],
    ["workflow_activity", "workflow_run", ["prompt", "opts_json", "result_json", "error_json"]],
    ["workflow_event", "workflow_run", ["payload_json"]],
  ] as const) {
    const body = columns.map((column) => `coalesce(t.${column},'')`).join(" || ' ' || ");
    queries.push(
      `select s.id as session_id,${body} as body,s.title from ${table} t ${owner ? `join ${owner} r on r.id=t.run_id` : ""} join session s on s.id=${owner ? "r" : "t"}.parent_session_id where s.time_deleted is null and instr(${body},'zcode-artifact://')>0`,
    );
  }
  return queries;
}

/** 所有进程共享删除屏障。进程存在但状态不明时保守拒绝，不用超时猜它已经退出。 */
export function inspectSessionDeletion(
  db: DatabaseSync,
  root: SessionId,
  ownerId: RuntimeOwner,
  options: { scanArtifactReferences?: boolean } = {},
): SessionDeletionSnapshot {
  return inspectSessionDeletions(db, [{ root, ...options }], ownerId)[0]!;
}

/**
 * 一批根的删除预检，结果按入参顺序，与逐个调用 inspectSessionDeletion 对同一数据完全一致。
 *
 * 修复原因：原实现逐个根各跑一遍 13 条 `instr(body,'zcode-artifact://')` 全表扫描，
 * 外加 fork 与 runtime presence 全表读取；259 个归档会话的预检要扫数千次全表，同步 SQLite
 * 阻塞 Agent 事件循环，弹窗停在“正在检查 0/N”，其他会话也变卡。
 * 修法：fork、presence 与引用 SQL 对整批只跑一遍，命中按被引用会话归属到各自根；
 * “树外”仍以单个根的视角判定（引用方不在该根 owned tree 内即外部引用，同批其他根也算）。
 * 没有产物文件的根不需要引用扫描，整批都不需要时 13 条 SQL 一条也不跑。
 */
export function inspectSessionDeletions(
  db: DatabaseSync,
  targets: readonly SessionDeletionInspectTarget[],
  ownerId: RuntimeOwner,
): SessionDeletionSnapshot[] {
  // 树、凭据、引用与运行代际必须来自同一版本；写锁复检复用调用方事务。
  return readInSnapshot(db, () => inspectDeletionSnapshot(db, targets, ownerId));
}

function inspectDeletionSnapshot(
  db: DatabaseSync,
  targets: readonly SessionDeletionInspectTarget[],
  ownerId: RuntimeOwner,
): SessionDeletionSnapshot[] {
  const receiptQuery = db.prepare(
    "select session_id,retained_artifacts,state from session_purge where root_id=? order by session_id",
  );
  const roots = targets.map((target) => {
    const receipt = receiptQuery.all(target.root) as Array<{
      session_id: SessionId;
      retained_artifacts: string;
      state: string;
    }>;
    const ids = receipt.length
      ? receipt.map((row) => row.session_id)
      : (listOwnedSessionTrees(db, [target.root]).get(target.root) ?? []);
    const retainedInReceipt = receipt.some(
      (row) => (JSON.parse(row.retained_artifacts) as string[]).length > 0,
    );
    return {
      root: target.root,
      receipt,
      ids,
      inside: new Set<string>(ids),
      scan: target.scanArtifactReferences !== false || retainedInReceipt,
      forks: [] as SessionDeletionSnapshot["forks"],
      references: new Map<string, SessionDeletionReference>(),
      foreignRuntime: false,
      localRuntimes: [] as Array<{ sessionId: SessionId; ownerId: string }>,
    };
  });
  type RootState = (typeof roots)[number];
  // 会话 → 包含它的根；同一会话可能同时属于批内多个根（例如重复目标）。
  const owners = new Map<string, RootState[]>();
  for (const state of roots)
    for (const id of state.ids) owners.set(id, [...(owners.get(id) ?? []), state]);

  // 独立 fork 可先于父会话单独准入删除；只过滤保留分叉，不影响按冻结凭据续删。
  if (owners.size)
    for (const row of db
      .prepare(
        `select id as sessionId,title,parent_id from session
         where time_deleted is null and parent_id is not null
           and not exists(select 1 from session_purge p where p.session_id = session.id)
         order by id`,
      )
      .iterate() as Iterable<{ sessionId: SessionId; title: string; parent_id: string | null }>) {
      if (!row.parent_id) continue;
      for (const state of owners.get(row.parent_id) ?? [])
        if (!state.inside.has(row.sessionId))
          state.forks.push({ sessionId: row.sessionId, title: row.title });
    }

  // 只有需要扫描的根参与引用归属；整批都不需要时完全跳过引用 SQL。
  const scanOwners = new Map<string, RootState[]>();
  for (const [id, states] of owners) {
    const scanning = states.filter((state) => state.scan);
    if (scanning.length) scanOwners.set(id, scanning);
  }
  if (scanOwners.size)
    for (const query of artifactReferenceQueries()) {
      const rows = db.prepare(query).iterate() as Iterable<{
        session_id: SessionId;
        body: string;
        title: string;
      }>;
      for (const row of rows) {
        for (const match of row.body.matchAll(/zcode-artifact:\/\/([^/"\\\s]+)\/([^"\\\s/?#]+)/g)) {
          const sessionId = decodeURIComponent(match[1]!) as SessionId;
          const artifactId = decodeURIComponent(match[2]!);
          for (const state of scanOwners.get(sessionId) ?? []) {
            // 引用方在同一根的 owned tree 内会随根一起删除，不算外部引用。
            if (state.inside.has(row.session_id)) continue;
            const key = `${sessionId}/${artifactId}`;
            const entry = state.references.get(key) ?? { sessionId, artifactId, referrers: [] };
            if (!entry.referrers.some((ref) => ref.sessionId === row.session_id))
              entry.referrers.push({ sessionId: row.session_id, title: row.title });
            state.references.set(key, entry);
          }
        }
      }
    }
  for (const state of roots)
    for (const row of state.receipt)
      for (const artifactId of JSON.parse(row.retained_artifacts) as string[]) {
        const key = `${row.session_id}/${artifactId}`;
        if (!state.references.has(key))
          state.references.set(key, { sessionId: row.session_id, artifactId, referrers: [] });
      }

  // 预检只观察，不在锁外按旧快照清退；登记和实际删除在写锁内重新判活。
  if (owners.size) {
    const rows = db.prepare(`${RUNTIME_PRESENCE_SQL} order by session_id,owner_id`).all() as RuntimePresence[];
    for (const row of rows) {
      const states = owners.get(row.session_id);
      if (!states) continue;
      if (isLocalRuntime(row, ownerId)) {
        for (const state of states)
          state.localRuntimes.push({ sessionId: row.session_id, ownerId: row.owner_id });
      } else if (runtimeProcessMayBeAlive(row.process_id)) {
        for (const state of states) state.foreignRuntime = true;
      }
    }
  }

  const admittedInput = db.prepare(
    "select 1 from session_input where session_id=? and status='admitted' limit 1",
  );
  const activeTarget = db.prepare(
    "select 1 from session_target where session_id=? and status='active' limit 1",
  );
  const factQuery = db.prepare("select id,time_updated,time_deleted from session where id=?");
  const sessionWorkspace = db.prepare(
    "select directory as path,workspace_id as identity,owner_project_path as owner from session where id=?",
  );
  const purgeWorkspace = db.prepare(
    "select workspace_path as path,workspace_identity as identity,owner_project_path as owner from session_purge where session_id=?",
  );
  return roots.map((state) => {
    const { ids, receipt, forks } = state;
    const pendingWork =
      !receipt.length && ids.some((id) => Boolean(admittedInput.get(id) || activeTarget.get(id)));
    const orderedReferences = [...state.references.values()].sort((a, b) =>
      `${a.sessionId}/${a.artifactId}`.localeCompare(`${b.sessionId}/${b.artifactId}`),
    );
    for (const ref of orderedReferences)
      ref.referrers.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    const facts = ids.map((id) => factQuery.get(id));
    const workspace = purgeWorkspace.get(state.root) ?? sessionWorkspace.get(state.root);
    const revision = createHash("sha256")
      .update(
        JSON.stringify({
          ids,
          facts,
          forks,
          references: orderedReferences,
          // 文件预检跨 await，同一连接的后台根也可能换代；旧空闲判断不能授权删除新 Runtime。
          localRuntimes: state.localRuntimes,
          pendingWork,
          workspace,
        }),
      )
      .digest("hex");
    return {
      ownerProjectPath: (workspace?.owner ?? undefined) as string | undefined,
      workspacePath: workspace?.path as string | undefined,
      workspaceIdentity: (workspace?.identity ?? undefined) as string | undefined,
      revision,
      sessionIds: ids,
      forks,
      references: orderedReferences,
      foreignRuntime: state.foreignRuntime,
      localRuntimeIds: state.localRuntimes.map(({ sessionId }) => sessionId),
      pendingWork,
      deleting: receipt.some((row) => row.state === "deleting"),
      completed: receipt.length > 0 && receipt.every((row) => row.state === "deleted"),
    };
  });
}

type RuntimePresence = { session_id: SessionId; owner_id: string; process_id: number | null };

// kill 只接受有符号 32 位 PID。先在 SQL 里隔离非法值，避免超大整数在读取时已抛错，
// 或把 0、负数当作进程组探测。无法判活的行仍参与互斥，不能在 WHERE 中直接滤掉。
const MAX_PROCESS_ID = 0x7fff_ffff;
const RUNTIME_PRESENCE_SQL = `select session_id,owner_id,
  case when typeof(process_id)='integer' and process_id between 1 and ${MAX_PROCESS_ID}
    then process_id end as process_id from session_runtime_presence`;

type RuntimeOwner = string | ReadonlyMap<SessionId, string>;

function isLocalRuntime(row: RuntimePresence, owner: RuntimeOwner): boolean {
  // 仅相信实际拿到的本代凭据；同 PID、相同前缀或相同 token 但 session 不同都不是本地拥有。
  const token = typeof owner === "string" ? owner : owner.get(row.session_id);
  return row.process_id === process.pid && row.owner_id === token;
}

function runtimeProcessMayBeAlive(pid: number | null): boolean {
  // 同一 PID 下不同 Worker / 连接也不能重入；只有明确的 ESRCH 可以回收。
  if (pid === null || pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
  }
}

/** 仅在 BEGIN IMMEDIATE 内调用。只有已准入的 complete 可以清除本连接的空闲预留。 */
function assertRuntimeAvailable(db: DatabaseSync, ids: readonly SessionId[], admittedOwner?: RuntimeOwner): void {
  for (const chunk of chunked(ids)) {
    const marks = chunk.map(() => "?").join(",");
    const rows = db.prepare(`${RUNTIME_PRESENCE_SQL} where session_id in (${marks})`)
      .all(...chunk) as RuntimePresence[];
    for (const row of rows) {
      if (admittedOwner && isLocalRuntime(row, admittedOwner)) continue;
      if (runtimeProcessMayBeAlive(row.process_id))
        throw Object.assign(new Error("session-data.running"), { code: "running" });
      db.prepare("delete from session_runtime_presence where session_id=? and owner_id=?")
        .run(row.session_id, row.owner_id);
    }
  }
}

export function releaseSessionRuntimes(
  db: DatabaseSync,
  credentials: Iterable<readonly [SessionId, string]>,
): void {
  // DELETE 必须独立提交；若混入共享连接当前事务，外层回滚会把已报告释放的预留重新留下。
  withSessionWriteTransaction(db, () => {
    const match = "where session_id=? and owner_id=? and process_id=?";
    const remove = db.prepare(`delete from session_runtime_presence ${match}`);
    for (const [id, token] of credentials) {
      const result = remove.run(id, token, process.pid);
      if (!result.changes && db.prepare(`select 1 from session_runtime_presence ${match}`).get(id, token, process.pid)) {
        throw new Error("Session runtime reservation was not released");
      }
    }
  });
}

export function reserveSessionRuntime(db: DatabaseSync, id: SessionId, reservationOwnerId: string): void {
  // 主键是 (session_id, owner_id)，仅靠 INSERT 不会互斥。墓碑检查、判活和登记共用一把写锁。
  let inserted = false;
  try {
    withSessionWriteTransaction(db, () => {
      assertSessionWritable(db, id);
      assertRuntimeAvailable(db, [id]);
      const result = db.prepare("insert into session_runtime_presence(session_id,owner_id,process_id) values(?,?,?)")
        .run(id, reservationOwnerId, process.pid);
      if (result.changes !== 1) throw new Error("Session runtime reservation was not recorded");
      inserted = true;
    });
  } catch (error) {
    // COMMIT 回执丢失时调用方拿不到释放句柄，按未发布的精确 token 补偿，不能按会话清退。
    if (inserted && db.isOpen && !db.isTransaction) {
      try {
        releaseSessionRuntimes(db, [[id, reservationOwnerId]]);
      } catch (releaseError) {
        throw new AggregateError([error, releaseError], "Session runtime reservation cleanup failed", { cause: error });
      }
    }
    throw error;
  }
}

export function beginSessionDeletion(
  db: DatabaseSync,
  root: SessionId,
  ownerId: RuntimeOwner,
  revision: string,
  operationId: string,
  retained: Array<{ sessionId: SessionId; artifactId: string }>,
  options: { scanArtifactReferences?: boolean; verifiedProjectPath?: string } = {},
): void {
  withSessionWriteTransaction(db, () => {
    // 写锁内复检与预检走同一批量实现，扫描判定由调用方沿用执行前检查的结果，revision 才可比。
    // 已知边界：无产物根在写锁内不重扫引用；列文件到加锁之间新产物被引用的情况发现不了。
    // 归档会话受 busy/runtime presence 约束不会在此窗口产生产物，接受该边界（见归档管理 spec）。
    const snapshot = inspectSessionDeletion(db, root, ownerId, options);
    if (snapshot.foreignRuntime || snapshot.pendingWork)
      throw Object.assign(new Error("session-data.running"), { code: "running" });
    if (snapshot.deleting || snapshot.completed) return;
    if (snapshot.revision !== revision || !snapshot.sessionIds.length)
      throw Object.assign(new Error("session-data.changed"), { code: "changed" });
    const insert = db.prepare(
      "insert into session_purge(session_id,root_id,operation_id,retained_artifacts,workspace_path,workspace_identity,owner_project_path,state) values(?,?,?,?,?,?,?,'deleting')",
    );
    for (const id of snapshot.sessionIds)
      insert.run(
        id,
        root,
        operationId,
        JSON.stringify(retained.filter((ref) => ref.sessionId === id).map((ref) => ref.artifactId)),
        snapshot.workspacePath ?? "",
        snapshot.workspaceIdentity ?? null,
        snapshot.ownerProjectPath ?? options.verifiedProjectPath ?? null,
      );
  });
}

export function completeSessionDeletion(
  db: DatabaseSync,
  root: SessionId,
  ownerId?: RuntimeOwner,
  deleteJournal?: (id: SessionId) => void,
): void {
  // 准入后普通树查询已不可见；按冻结凭据清理，并让终态回写失败时正文和水位一起回滚。
  db.exec("pragma foreign_keys = on");
  withSessionWriteTransaction(db, () => {
    const rows = db
      .prepare("select session_id from session_purge where root_id=? and state='deleting'")
      .all(root) as Array<{ session_id: SessionId }>;
    if (!rows.length) return;
    const ids = rows.map((row) => row.session_id);
    // 删除凭据可跨连接续办，但不能代替原连接结算仍在排空的 Runtime。
    assertRuntimeAvailable(db, ids, ownerId);
    for (const id of ids) deleteJournal?.(id);
    purgeSessionRows(db, ids);
    db.prepare("update session_purge set state='deleted' where root_id=? and state='deleting'").run(root);
  });
}
