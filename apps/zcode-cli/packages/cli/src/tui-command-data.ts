import type { TuiSessionMetadata } from "@zcode/tui";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { RunDependencies } from "./cli-types.js";
import type { CommandCenterSessionPreviewEntry } from "./command-center/types.js";

type TuiMetadataSource = {
  getSessionMetadata?: () => Promise<TuiSessionMetadata>;
};

export async function listCustomCommandsForTui(deps: RunDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.listCustomCommands) {
    return await deps.listCustomCommands({ env, logger: deps.logger, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.listZCodeCustomCommands({ env, logger: deps.logger, workingDirectory });
}

export async function loadCustomCommandForTui(deps: RunDependencies, name: string) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.loadCustomCommand) {
    return await deps.loadCustomCommand({ env, logger: deps.logger, name, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.loadZCodeCustomCommand({
    env,
    logger: deps.logger,
    name,
    workingDirectory,
  });
}

export async function listSkillsForTui(deps: RunDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  const listZCodeSkillsForTui = deps.listSkills ?? (await loadBootstrapModule()).listZCodeSkills;
  return await listZCodeSkillsForTui({
    env,
    logger: deps.logger,
    workingDirectory,
  });
}

export async function listSessionsForTui(deps: RunDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  const listZCodeSessionsForTui =
    deps.listSessions ?? (await loadBootstrapModule()).listZCodeSessions;
  const sessions = await listZCodeSessionsForTui({
    directory: workingDirectory,
    env,
    limit: 50,
  });
  return sessions.map((session) => {
    const preview = normalizeSessionPreview(session);
    return {
      directory: session.directory,
      id: session.id,
      parentId: session.parentID,
      ...(preview ? { preview } : {}),
      title: session.title,
      updatedAt: session.time.updated,
    };
  });
}

/**
 * 归一化会话预览：老 Host / 缺字段 / 形状不完整都返回 undefined，由 TUI 回退到
 * `secondary + meta`。只做形状校验，不改写摘要内容。
 */
function normalizeSessionPreview(
  session: unknown,
): CommandCenterSessionPreviewEntry[] | undefined {
  if (!session || typeof session !== "object") return undefined;
  const raw = (session as { preview?: unknown }).preview;
  if (!Array.isArray(raw)) return undefined;

  const entries: CommandCenterSessionPreviewEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { role, text, time } = item as { role?: unknown; text?: unknown; time?: unknown };
    if (typeof text !== "string" || text.trim().length === 0) continue;
    const normalizedRole = readOptionalPreviewText(role);
    const normalizedTime = readOptionalPreviewText(time);
    entries.push({
      ...(normalizedRole ? { role: normalizedRole } : {}),
      text,
      ...(normalizedTime ? { time: normalizedTime } : {}),
    });
  }
  return entries.length > 0 ? entries : undefined;
}

function readOptionalPreviewText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function loadInitialTuiSessionMetadata(
  promptHandler: TuiMetadataSource,
): Promise<TuiSessionMetadata> {
  try {
    return (await promptHandler.getSessionMetadata?.()) ?? {};
  } catch (error) {
    if (isStartupGateError(error)) {
      throw error;
    }
    return {};
  }
}

function isStartupGateError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "SqliteSessionStorageError";
}
