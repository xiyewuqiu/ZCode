import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ZCODE_VERSION, toZhOrEnLocale, type Locale } from "@zcode/shared";

const MENU_KEY_NAME = "ZCode.OpenInZCode";
const DIRECTORY_MENU_KEY = `HKCU\\Software\\Classes\\Directory\\shell\\${MENU_KEY_NAME}`;
const DRIVE_MENU_KEY = `HKCU\\Software\\Classes\\Drive\\shell\\${MENU_KEY_NAME}`;
// 系统右键菜单只内置中英；其它界面语言用英文。
const MENU_LABELS: Record<"zh-CN" | "en-US", string> = {
  "zh-CN": "在ZCode中打开",
  "en-US": "Open in ZCode",
};

type Logger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
};

export interface WindowsOpenFolderRegistryOperation {
  args: string[];
}

export function getWindowsOpenFolderMenuName(locale: Locale): string {
  return MENU_LABELS[toZhOrEnLocale(locale)];
}

function quoteWindowsCommandArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

export function buildWindowsOpenFolderCommand(
  executablePath: string,
  appArgs: readonly string[] = [],
): string {
  return [
    quoteWindowsCommandArg(executablePath),
    ...appArgs.map(quoteWindowsCommandArg),
    "--open-workspace",
    '"%1"',
  ].join(" ");
}

export function buildWindowsOpenFolderRegistryOperations(options: {
  executablePath: string;
  appArgs?: readonly string[];
  locale: Locale;
}): WindowsOpenFolderRegistryOperation[] {
  const command = buildWindowsOpenFolderCommand(options.executablePath, options.appArgs ?? []);
  const menuName = getWindowsOpenFolderMenuName(options.locale);
  const menuKeys = [DIRECTORY_MENU_KEY, DRIVE_MENU_KEY];

  return menuKeys.flatMap((menuKey) => [
    { args: ["add", menuKey, "/ve", "/d", menuName, "/f"] },
    { args: ["add", menuKey, "/v", "MUIVerb", "/t", "REG_SZ", "/d", menuName, "/f"] },
    { args: ["add", menuKey, "/v", "Icon", "/t", "REG_SZ", "/d", options.executablePath, "/f"] },
    { args: ["add", `${menuKey}\\command`, "/ve", "/d", command, "/f"] },
  ]);
}

/**
 * 注册表写入结果只由「应用版本 + 文案语言 + 可执行路径 + 启动参数」决定。
 * 冷启动每次重跑 ~8 次 reg.exe 纯属浪费（Windows 上是一次完整进程创建 + 注册表事务），
 * 因此把指纹落在 userData，未变化时直接跳过。
 */
export function buildWindowsOpenFolderFingerprint(options: {
  executablePath: string;
  appArgs: readonly string[];
  locale: Locale;
  appVersion: string;
}): string {
  return [options.appVersion, options.locale, options.executablePath, ...options.appArgs].join(
    "\u0000",
  );
}

async function readInstalledFingerprint(stateFilePath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(stateFilePath, "utf8")) as {
      fingerprint?: unknown;
    };
    return typeof parsed.fingerprint === "string" ? parsed.fingerprint : null;
  } catch {
    return null;
  }
}

async function writeInstalledFingerprint(
  stateFilePath: string,
  fingerprint: string,
): Promise<void> {
  try {
    await mkdir(dirname(stateFilePath), { recursive: true });
    await writeFile(stateFilePath, JSON.stringify({ fingerprint }), "utf8");
  } catch {
    // 状态写入失败只会让下次启动重跑一遍注册表写入，不影响菜单可用性。
  }
}

function runRegAdd(args: readonly string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("reg.exe", [...args], {
      stdio: "ignore",
      windowsHide: true,
    });

    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }

      reject(new Error(`reg.exe exited with code ${code ?? "unknown"}`));
    });
  });
}

type WindowsOpenFolderInstallOptions = {
  platform: NodeJS.Platform;
  executablePath: string;
  argv: readonly string[];
  isDefaultApp: boolean;
  locale: Locale;
  logger: Logger;
  /** 上次成功写入注册表时的指纹文件；缺省时每次都重写（语言切换等显式调用仍应重写）。 */
  stateFilePath?: string;
  appVersion?: string;
};

// 安装批次串行化：启动后的延迟安装与用户立刻切语言可能并发写同一批注册表键。
// runWindowsOpenFolderInstall 内部吞掉所有失败，链上不会残留 rejection。
let windowsInstallChain: Promise<void> = Promise.resolve();

export function installWindowsOpenFolderContextMenu(
  options: WindowsOpenFolderInstallOptions,
): Promise<void> {
  windowsInstallChain = windowsInstallChain.then(() => runWindowsOpenFolderInstall(options));
  return windowsInstallChain;
}

async function runWindowsOpenFolderInstall(
  options: WindowsOpenFolderInstallOptions,
): Promise<void> {
  if (options.platform !== "win32") {
    return;
  }

  const appArgs =
    // 开发态 Windows 的 process.execPath 是 Electron 可执行文件。
    // 注册表命令必须同时带上应用入口，否则 Explorer 右键菜单只能启动空 Electron。
    options.isDefaultApp && options.argv[1] ? [resolve(options.argv[1])] : [];
  const fingerprint = options.stateFilePath
    ? buildWindowsOpenFolderFingerprint({
        executablePath: options.executablePath,
        appArgs,
        locale: options.locale,
        appVersion: options.appVersion ?? ZCODE_VERSION,
      })
    : null;

  if (
    options.stateFilePath &&
    fingerprint &&
    (await readInstalledFingerprint(options.stateFilePath)) === fingerprint
  ) {
    return;
  }

  const operations = buildWindowsOpenFolderRegistryOperations({
    executablePath: options.executablePath,
    appArgs,
    locale: options.locale,
  });

  try {
    await Promise.all(operations.map((operation) => runRegAdd(operation.args)));
    if (options.stateFilePath && fingerprint) {
      await writeInstalledFingerprint(options.stateFilePath, fingerprint);
    }

    options.logger.info("[open-folder] Windows Explorer 右键菜单已安装或更新", {
      executablePath: options.executablePath,
      hasDefaultAppEntry: appArgs.length > 0,
      locale: options.locale,
    });
  } catch (error) {
    options.logger.warn("[open-folder] Windows Explorer 右键菜单安装失败", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
