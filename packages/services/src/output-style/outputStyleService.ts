import type { OutputStyle, OutputStyleConfig } from "@zcode/shared";
import type { IOutputStyleService } from "./outputStyle.js";
import { access, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServiceLogger, getLogErrorName } from "#src/logger/serviceLogger.js";

const logger = createServiceLogger("output-style-service");
const DEFAULT_OUTPUT_STYLE = "default";
const SETTINGS_FILE = "settings.json";

const BUILT_IN_STYLES: OutputStyle[] = [
  {
    id: "default",
    name: "Default",
    description:
      "Completes coding tasks efficiently and provides concise responses",
    content: "",
    isBuiltIn: true,
    enabled: true,
  },
  {
    id: "explanatory",
    name: "Explanatory",
    description:
      "Explains implementation choices and codebase patterns",
    content: "",
    isBuiltIn: true,
    enabled: false,
  },
  {
    id: "learning",
    name: "Learning",
    description:
      "Pauses and asks you to write small pieces of code for hands-on practice",
    content: "",
    isBuiltIn: true,
    enabled: false,
  },
];

function resolveUserHomeDir(): string {
  const envHome = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

function getUserOutputStylesDir(): string {
  return join(resolveUserHomeDir(), ".claude", "output-styles");
}

function getUserClaudeSettingsPath(): string {
  return join(resolveUserHomeDir(), ".claude", SETTINGS_FILE);
}

interface ClaudeSettingsConfig {
  outputStyle?: string;
  hooks?: unknown;
  [key: string]: unknown;
}

/**
 * Read JSON file safely
 */
async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    if (!existsSync(filePath)) {
      return null;
    }
    const content = await readFile(filePath, "utf-8");
    return JSON.parse(content) as T;
  } catch (error) {
    // 修复原因（2026-12-27）：读取失败仍可使用默认样式，按可恢复异常记录，避免输出配置正文。
    logger.warn(undefined, "Failed to read output style settings:", getLogErrorName(error));
    return null;
  }
}

/**
 * Write JSON file safely
 */
async function writeJsonFile<T>(filePath: string, data: T): Promise<void> {
  try {
    await writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
  } catch (error) {
    logger.error(undefined, "Failed to write JSON file:", getLogErrorName(error));
    throw error;
  }
}

/**
 * 解析 markdown 格式的 output style 文件
 */
function parseMarkdownStyle(
  content: string,
  filename?: string,
): { name: string; description: string } {
  const nameMatch = content.match(/^name:\s*(.+)$/m);
  const descMatch = content.match(/^description:\s*(.+)$/m);

  let name = nameMatch?.[1]?.trim() ?? "";

  if (!name && filename) {
    name = filename.replace(/\.md$/, "");
  }

  if (!name) {
    name = "Custom Style";
  }

  const description = descMatch?.[1]?.trim() ?? "";

  return { name, description };
}

/**
 * 创建 OutputStyle 服务实例
 */
export function createOutputStyleService(): IOutputStyleService {
  async function getActiveStyle(): Promise<{ styleId: string | null }> {
    const settingsPath = getUserClaudeSettingsPath();
    const settings = await readJsonFile<ClaudeSettingsConfig>(settingsPath);
    return { styleId: settings?.outputStyle ?? null };
  }

  async function setActiveStyle(params: { styleId: string }): Promise<void> {
    const { styleId } = params;
    const settingsPath = getUserClaudeSettingsPath();
    const claudeDir = join(resolveUserHomeDir(), ".claude");

    // Ensure directory exists
    if (!existsSync(claudeDir)) {
      await mkdir(claudeDir, { recursive: true });
    }

    // Read existing settings.json
    const existingSettings = (await readJsonFile<ClaudeSettingsConfig>(settingsPath)) || {};

    // Update outputStyle
    const newSettings: ClaudeSettingsConfig = {
      ...existingSettings,
      outputStyle: styleId,
    };

    await writeJsonFile(settingsPath, newSettings);
  }

  async function listStyles(): Promise<{ styles: OutputStyle[] }> {
    const stylesDir = getUserOutputStylesDir();
    const customStyles: OutputStyle[] = [];

    const { styleId } = await getActiveStyle();
    const activeStyleId = styleId ?? DEFAULT_OUTPUT_STYLE;

    try {
      await access(stylesDir);
      const entries = await readdir(stylesDir, { withFileTypes: true });

      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          try {
            const filePath = join(stylesDir, entry.name);
            const content = await readFile(filePath, "utf-8");
            const { name, description } = parseMarkdownStyle(content, entry.name);
            const styleId = `custom-${entry.name.replace(".md", "")}`;

            customStyles.push({
              id: styleId,
              name,
              description,
              content,
              isBuiltIn: false,
              enabled: styleId === activeStyleId,
              filePath,
            });
          } catch (error) {
            logger.warn(undefined, "Failed to read output style file:", getLogErrorName(error));
          }
        }
      }
    } catch (error) {
      // 修复原因（2026-12-27）：样式目录不可访问时仍回退内置样式，但不能静默丢失权限/IO 诊断。
      logger.warn(undefined, "Failed to read output styles directory:", getLogErrorName(error));
    }

    // 按名称排序
    customStyles.sort((a, b) => a.name.localeCompare(b.name));

    // 合并内置和自定义 styles，标记激活状态
    const allStyles: OutputStyle[] = [
      ...BUILT_IN_STYLES.map((style) => ({
        ...style,
        enabled: style.id === activeStyleId,
      })),
      ...customStyles,
    ];

    return { styles: allStyles };
  }

  async function addStyle(params: { config: OutputStyleConfig }): Promise<void> {
    const { config } = params;
    const stylesDir = getUserOutputStylesDir();

    try {
      await mkdir(stylesDir, { recursive: true });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") {
        throw error;
      }
    }

    const filename = `${config.name.toLowerCase().replace(/\s+/g, "-")}.md`;
    const filePath = join(stylesDir, filename);

    // 生成文件内容
    const content = `name: ${config.name}
description: ${config.description}

${config.content}`;

    await writeFile(filePath, content, "utf-8");
  }

  async function updateStyle(params: {
    id: string;
    config: OutputStyleConfig;
  }): Promise<void> {
    const { id, config } = params;

    // 移除 'custom-' 前缀获取文件名
    const baseId = id.startsWith("custom-") ? id.slice(7) : id;
    const stylesDir = getUserOutputStylesDir();
    const filename = `${baseId}.md`;
    const filePath = join(stylesDir, filename);

    // 生成文件内容
    const content = `name: ${config.name}
description: ${config.description}

${config.content}`;

    await writeFile(filePath, content, "utf-8");
  }

  async function deleteStyle(params: { id: string }): Promise<void> {
    const { id } = params;

    // 移除 'custom-' 前缀获取文件名
    const baseId = id.startsWith("custom-") ? id.slice(7) : id;
    const stylesDir = getUserOutputStylesDir();
    const filename = `${baseId}.md`;
    const filePath = join(stylesDir, filename);

    await rm(filePath, { force: true });
  }

  async function getUserStylesDirectory(): Promise<{ path: string }> {
    const stylesDir = getUserOutputStylesDir();

    try {
      await mkdir(stylesDir, { recursive: true });
    } catch {
      // 目录已存在
    }

    return { path: stylesDir };
  }

  return {
    listStyles,
    addStyle,
    updateStyle,
    deleteStyle,
    getUserStylesDirectory,
    setActiveStyle,
    getActiveStyle,
  };
}
