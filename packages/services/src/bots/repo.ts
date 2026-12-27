import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { z, ZodError } from "zod";
import { atomicWritePrivateTextFile, backupCorruptFile, withFileLock } from "@zcode/shared/node";
import type { BotStorageIssue } from "#src/bots/bots.js";
import {
  botsConfigFileSchema,
  botsStateFileSchema,
  type BotsConfigFile,
  type BotsStateFile,
  type BotContextState,
} from "@zcode/shared";
import { getAppConfigDir } from "#src/paths.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  BOTS_CONFIG_FILE,
  BOTS_STATE_FILE,
  createDefaultBotsConfig,
} from "./config.js";

// 旧 session/send 无可查询的准入 ACK。仅在已有 Bot 状态中保存派发事实，
// 不把它当作 CLI 队列，也不把历史回执暴露给 RPC 或允许普通上下文写入覆盖它。
const attachmentReceipt = z.object({ taskId: z.string().min(1), started: z.boolean() });
const storedStateSchema = botsStateFileSchema.extend({
  bots: z.record(
    z.string(),
    botsStateFileSchema.shape.bots.valueType.extend({
      privateAttachmentReceipts: z.record(z.string(), attachmentReceipt).optional(),
    }),
  ),
});
type StoredContext = BotContextState & {
  privateAttachmentReceipts?: Record<string, z.infer<typeof attachmentReceipt>>;
};
type StoredState = { version: 3; bots: Record<string, StoredContext> };

const log = createServiceLogger("bots.storage");
const storageFiles = {
  config: [BOTS_CONFIG_FILE],
  state: [BOTS_STATE_FILE],
};

class BotStorageCorruptionError extends Error {
  constructor(readonly issue: BotStorageIssue) {
    super(`Invalid Bot data file "${issue.filename}". Back up and restore it in Bot settings.`);
  }
}

function fingerprint(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseStorage(kind: BotStorageIssue["kind"], value: unknown) {
  return kind === "config"
    ? botsConfigFileSchema.parse(value)
    : storedStateSchema.parse(value);
}

async function readOptionalJson<T>(
  path: string,
  parse: (value: unknown) => T,
): Promise<T | undefined> {
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return parse(JSON.parse(raw.toString("utf8")));
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof ZodError)) throw error;
    // 原因：直接透传 JSON 错误既不指出损坏文件，又可能把凭据片段带进日志和提示。
    // 只记录文件元数据和调用帧；保留原文件，不清空绑定或回退到旧版数据。
    const filename = basename(path);
    log.error(undefined, "Invalid Bot JSON file", {
      filename,
      sizeBytes: raw.byteLength,
      errorName: error instanceof Error ? error.name : "UnknownError",
      stack:
        error instanceof Error
          ? error.stack
              ?.split("\n")
              .filter((line) => /^\s+at /.test(line))
              .join("\n")
          : undefined,
    });
    throw new BotStorageCorruptionError({
      kind: storageFiles.config.includes(filename) ? "config" : "state",
      filename,
      fingerprint: fingerprint(raw),
    });
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await atomicWritePrivateTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export class BotsRepo {
  private readonly configDir = getAppConfigDir();
  async readConfig(): Promise<BotsConfigFile> {
    // 全新安装只需要创建 v3 默认文件；不再读取 bot-config.json / bot-state.v2.json 做一次性导入。
    const path = join(this.configDir, BOTS_CONFIG_FILE);
    return withFileLock(path, async () => {
      const current = await readOptionalJson(path, botsConfigFileSchema.parse);
      if (current !== undefined) return current;
      const config = createDefaultBotsConfig();
      await writeJson(path, config);
      return config;
    });
  }

  async writeConfig(config: BotsConfigFile): Promise<BotsConfigFile> {
    const parsed = botsConfigFileSchema.parse(config);
    const path = join(this.configDir, BOTS_CONFIG_FILE);
    await withFileLock(path, () => writeJson(path, parsed));
    return parsed;
  }

  async readState(): Promise<BotsStateFile> {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, async () => {
      const state = await this.readStateUnlocked(path);
      for (const context of Object.values(state.bots)) delete context.privateAttachmentReceipts;
      return state;
    });
  }

  private async readStateUnlocked(path: string): Promise<StoredState> {
    const current = await readOptionalJson(path, storedStateSchema.parse);
    if (current !== undefined) return current;
    const state: StoredState = { version: 3, bots: {} };
    await writeJson(path, state);
    return state;
  }

  async readPrivateAttachmentReceipt(botId: string, inputId: string) {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, async () => {
      const state = await this.readStateUnlocked(path);
      return state.bots[botId]?.privateAttachmentReceipts?.[inputId];
    });
  }

  async recordPrivateAttachment(
    context: BotContextState,
    inputId: string,
    phase: "reserve" | "started",
  ): Promise<boolean> {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, async () => {
      const state = await this.readStateUnlocked(path);
      const current = state.bots[context.botId];
      if (
        !current || current.group || !context.activeTaskId ||
        current.activeTaskId !== context.activeTaskId ||
        current.privateBindingId !== context.privateBindingId ||
        (current.workspaceIdentity?.trim() || current.workspacePath) !==
          (context.workspaceIdentity?.trim() || context.workspacePath)
      ) return false;
      const receipts = (current.privateAttachmentReceipts ??= {});
      const prior = receipts[inputId];
      // 读和占位必须同锁；迟到的旧流既不能创建回执，也不能重置已观察到的执行。
      if (phase === "reserve") {
        if (prior) return false;
        receipts[inputId] = { taskId: context.activeTaskId, started: false };
      } else {
        if (!prior || prior.started || prior.taskId !== context.activeTaskId) return false;
        prior.started = true;
      }
      await writeJson(path, state);
      return true;
    });
  }

  async getStorageIssues(): Promise<BotStorageIssue[]> {
    const results = await Promise.allSettled([this.readConfig(), this.readState()]);
    return results.flatMap((result) => {
      if (result.status === "fulfilled") return [];
      if (result.reason instanceof BotStorageCorruptionError) return [result.reason.issue];
      // 权限、磁盘和其他 IO 错误不能当作数据损坏而提供重建入口。
      throw result.reason;
    });
  }

  async recoverStorage(issues: BotStorageIssue[]): Promise<void> {
    if (
      !Array.isArray(issues) ||
      issues.length === 0 ||
      issues.length > 2 ||
      issues.some(
        (issue) =>
          !issue ||
          (issue.kind !== "config" && issue.kind !== "state") ||
          typeof issue.filename !== "string" ||
          typeof issue.fingerprint !== "string",
      ) ||
      new Set(issues.map((issue) => issue.kind)).size !== issues.length
    )
      throw new Error("Invalid Bot recovery request.");
    // 原因：确认框可能持有旧快照。固定锁顺序，并在锁内核对当前权威文件，不能覆盖后来保存的数据。
    await withFileLock(join(this.configDir, BOTS_CONFIG_FILE), () =>
      withFileLock(join(this.configDir, BOTS_STATE_FILE), async () => {
        for (const expected of issues) {
          const filenames = storageFiles[expected.kind];
          let actual: BotStorageIssue | undefined;
          if (!filenames) throw new Error("Invalid Bot recovery request.");
          for (const filename of filenames) {
            try {
              const value = await readOptionalJson(join(this.configDir, filename), (value) =>
                parseStorage(expected.kind, value),
              );
              if (value !== undefined) break;
            } catch (error) {
              if (!(error instanceof BotStorageCorruptionError)) throw error;
              actual = error.issue;
              break;
            }
          }
          if (
            !actual ||
            actual.filename !== expected.filename ||
            actual.fingerprint !== expected.fingerprint
          ) {
            throw new Error("Bot data changed. Reload Bot settings before restoring.");
          }
        }
        // 所有原件都备份并核验成功后才重建；不删除密钥，也不回读可能过时的旧版身份。
        for (const issue of issues) {
          const backup = await backupCorruptFile(join(this.configDir, issue.filename));
          if (fingerprint(await readFile(backup)) !== issue.fingerprint) {
            throw new Error("Bot backup verification failed. Original data was kept.");
          }
        }
        for (const issue of issues) {
          await writeJson(
            join(this.configDir, storageFiles[issue.kind][0]!),
            issue.kind === "config" ? createDefaultBotsConfig() : { version: 3, bots: {} },
          );
          log.info(undefined, "Restored Bot storage after confirmed backup", {
            filename: issue.filename,
          });
        }
      }),
    );
  }

  /** 锁覆盖完整读改写，避免两个 Bot 或 provider cursor 覆盖其他 context。 */
  async updateContext(
    botId: string,
    update: (current: BotContextState | undefined) => BotContextState | undefined,
  ): Promise<BotContextState | undefined> {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, async () => {
      const state = await this.readStateUnlocked(path);
      const current = state.bots[botId];
      const receipts = current?.privateAttachmentReceipts;
      if (current) delete current.privateAttachmentReceipts;
      const next = update(current);
      if (next) state.bots[botId] = { ...next, privateAttachmentReceipts: receipts };
      else delete state.bots[botId];
      const parsed = storedStateSchema.parse(state);
      await writeJson(path, parsed);
      const result = parsed.bots[botId];
      if (result) delete result.privateAttachmentReceipts;
      return result;
    });
  }

  async writeState(state: BotsStateFile): Promise<BotsStateFile> {
    const parsed = botsStateFileSchema.parse(state);
    const path = join(this.configDir, BOTS_STATE_FILE);
    await withFileLock(path, async () => {
      // 全量快照可能早于附件派发；只保留锁内最新回执，显式删除的 Bot 不恢复。
      const latest = await this.readStateUnlocked(path);
      const bots: Record<string, StoredContext> = { ...parsed.bots };
      for (const [key, context] of Object.entries(bots)) {
        const receipts = latest.bots[key]?.privateAttachmentReceipts;
        if (receipts && !context.group) bots[key] = { ...context, privateAttachmentReceipts: receipts };
      }
      await writeJson(path, { ...parsed, bots });
    });
    return parsed;
  }
}
