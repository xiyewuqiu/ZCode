// 会话常驻注册表的磁盘持久化（仅 main 使用）。
//
// 约束：
// - 只保存归属元数据（sessionId/workspacePath/workspaceIdentity/owner 归属），
//   绝不保存消息投影、任务事实或第二份会话状态；会话事实唯一持久源仍是 CLI/session-store。
// - 文件带 version + sha256 checksum，读取时严格校验；缺文件/损坏/版本不符一律 fail-safe 返回空，
//   不抛异常拖垮 main 启动。
// - 写入采用临时文件 + rename 原子替换，避免半截 JSON 被后续进程读到。
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

export const SESSION_RESIDENT_REGISTRY_VERSION = 1;
export const SESSION_RESIDENT_REGISTRY_FILE_NAME = "session-resident-registry.json";

const nonEmptyStringSchema = z.string().trim().min(1);

export const sessionResidentRegistryEntrySchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    workspacePath: nonEmptyStringSchema,
    workspaceIdentity: nonEmptyStringSchema.optional(),
    ownerHostId: nonEmptyStringSchema,
    ownerWindowId: z.number().int().nonnegative(),
    writeLeaseId: nonEmptyStringSchema,
    acquiredAt: z.number().finite(),
  })
  .strict();
export type SessionResidentRegistryEntry = z.infer<typeof sessionResidentRegistryEntrySchema>;

const sessionResidentRegistryFileSchema = z
  .object({
    version: z.literal(SESSION_RESIDENT_REGISTRY_VERSION),
    updatedAt: z.number().finite(),
    checksum: z.string().regex(/^[0-9a-f]{64}$/),
    entries: z.array(sessionResidentRegistryEntrySchema).max(10_000),
  })
  .strict();

export interface SessionResidentRegistryStoreLogger {
  warn: (...args: unknown[]) => void;
}

export interface SessionResidentRegistryStore {
  readonly filePath: string;
  load(): SessionResidentRegistryEntry[];
  /** 同步提交；文件存储以 false 表示未落盘，兼容既有不返回结果的注入实现。 */
  save(entries: readonly SessionResidentRegistryEntry[]): unknown;
  clear(): unknown;
}

export interface SessionResidentRegistryStoreOptions {
  /** 显式文件路径（main 注入 userData/state 目录时使用；测试可直接注入）。 */
  filePath?: string;
  /** 注册表根目录；未提供 filePath 时写入 `<rootDir>/session-resident-registry.json`。 */
  rootDir?: string;
  logger?: SessionResidentRegistryStoreLogger;
}

const NOOP_LOGGER: SessionResidentRegistryStoreLogger = {
  warn: () => {},
};

function sortEntries(
  entries: readonly SessionResidentRegistryEntry[],
): SessionResidentRegistryEntry[] {
  return [...entries].sort((left, right) => left.sessionId.localeCompare(right.sessionId));
}

function checksumOf(entries: readonly SessionResidentRegistryEntry[]): string {
  // checksum 覆盖 version + 排序后的 entries；updatedAt 只是写入时间元数据，不参与校验。
  return createHash("sha256")
    .update(JSON.stringify({ version: SESSION_RESIDENT_REGISTRY_VERSION, entries }))
    .digest("hex");
}

function resolveFilePath(options: SessionResidentRegistryStoreOptions): string {
  const filePath = options.filePath?.trim();
  if (filePath) return filePath;
  const rootDir = options.rootDir?.trim();
  if (rootDir) return join(rootDir, SESSION_RESIDENT_REGISTRY_FILE_NAME);
  throw new Error("Session resident registry store requires filePath or rootDir");
}

/**
 * 创建注册表存储。任何读写失败只记 warn，不向调用方抛异常；
 * 损坏/校验失败视为空注册表，保证启动与运行 fail-safe。
 */
export function createSessionResidentRegistryStore(
  options: SessionResidentRegistryStoreOptions = {},
): SessionResidentRegistryStore {
  const filePath = resolveFilePath(options);
  const logger = options.logger ?? NOOP_LOGGER;

  const save = (entries: readonly SessionResidentRegistryEntry[]): boolean => {
    // 读写必须使用同一套字段顺序、trim 和数量上限；否则写出的校验和会在重启归一化后失效。
    // 非法快照不能覆盖上一份仍可恢复的文件。
    const parsed = sessionResidentRegistryFileSchema.shape.entries.safeParse(entries);
    if (!parsed.success) {
      logger.warn("[session-resident] refusing invalid registry snapshot", {
        filePath,
        issues: parsed.error.issues.map((issue) => issue.message),
      });
      return false;
    }
    const normalized = sortEntries(parsed.data);
    const payload = {
      version: SESSION_RESIDENT_REGISTRY_VERSION,
      updatedAt: Date.now(),
      checksum: checksumOf(normalized),
      entries: normalized,
    };
    const tempFile = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(tempFile, JSON.stringify(payload, null, 2), "utf8");
      renameSync(tempFile, filePath);
      return true;
    } catch (error) {
      try {
        unlinkSync(tempFile);
      } catch {
        // 临时文件可能根本未创建或已随 rename 消失，清理失败忽略。
      }
      logger.warn("[session-resident] failed to persist registry", {
        filePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  return {
    filePath,
    load: () => {
      try {
        const raw = readFileSync(filePath, "utf8");
        const parsedJson = JSON.parse(raw) as unknown;
        const parsed = sessionResidentRegistryFileSchema.safeParse(parsedJson);
        if (!parsed.success) {
          logger.warn("[session-resident] registry file is invalid; ignoring persisted entries", {
            filePath,
            issues: parsed.error.issues.map((issue) => issue.message),
          });
          return [];
        }
        const entries = sortEntries(parsed.data.entries);
        if (checksumOf(entries) !== parsed.data.checksum) {
          logger.warn("[session-resident] registry checksum mismatch; ignoring persisted entries", {
            filePath,
          });
          return [];
        }
        const seen = new Set<string>();
        const unique: SessionResidentRegistryEntry[] = [];
        for (const entry of entries) {
          if (seen.has(entry.sessionId)) continue;
          seen.add(entry.sessionId);
          unique.push(entry);
        }
        return unique;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code !== "ENOENT") {
          logger.warn("[session-resident] failed to read registry; using empty registry", {
            filePath,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return [];
      }
    },
    save,
    clear: () => save([]),
  };
}
