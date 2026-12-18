import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { runCommand } from "./spawn-command.mjs";

// Bugfix: Windows GNU tar（Git Bash）会把绝对路径里的盘符冒号（C:）当成远程主机名，
// 反斜杠路径也会被 MSYS 参数转换破坏。tar 参数统一转正斜杠，归档路径优先改用
// 相对 cwd 的形式避开盘符冒号；对 bsdtar 与 Linux/macOS CI 无影响。
function toTarPosixPath(pathValue) {
  return pathValue.replaceAll("\\", "/");
}

export function resolveTarArchiveArg(archivePath, cwd) {
  if (process.platform === "win32") {
    try {
      const relativeArchivePath = relative(cwd, archivePath);
      if (relativeArchivePath && !relativeArchivePath.startsWith("..")) {
        return toTarPosixPath(relativeArchivePath);
      }
    } catch {
      // 跨盘符时 relative 会抛错。下面退回绝对路径 + --force-local，
      // 不能只依赖「bsdtar 可用」——Git Bash 的 GNU tar 1.35 同样会把
      // `D:/...` 的盘符冒号当成远程主机名，报 "Cannot connect to D"。
    }
  }

  return toTarPosixPath(archivePath);
}

/**
 * 是否需要给 tar 加 `--force-local`。
 *
 * 只在 Windows 且归档路径是带盘符的绝对路径时可能需要：GNU tar 把 `X:` 前缀
 * 解释为远程主机（rsh 语义），跨盘符解包（仓库在 D:、临时目录在 C:）必失败。
 *
 * 但**能不能加要问 tar 自己**：这个参数是 GNU tar 独有的，bsdtar（GitHub Actions
 * 的 windows runner 就是它）不认，加上去会直接 `Option --force-local is not supported`
 * 并让整个构建失败。所以这里只判断「需不需要」，实际加不加由
 * `tarSupportsForceLocal()` 探测决定。
 */
export function needsForceLocal(archiveArg) {
  return process.platform === "win32" && /^[A-Za-z]:\//u.test(archiveArg);
}

/** 探测结果缓存：同一个进程里没必要反复问 tar 自己的用法。 */
let forceLocalSupport = null;

/**
 * 探测当前 tar 是否支持 `--force-local`。
 *
 * 为什么不按实现名猜（GNU vs bsdtar）：`process.env` 里没有可靠字段，
 * 靠 `tar --version` 文本判断在 Windows 上还会被不同发行包的输出格式坑到。
 * 直接看 `tar --help` 里有没有这个参数最稳——支持就加，不支持就当它不存在，
 * 两种情况都退化成「用相对路径或直接绝对路径」的原有行为。
 */
export function tarSupportsForceLocal() {
  if (forceLocalSupport !== null) return forceLocalSupport;
  try {
    const result = spawnSync("tar", ["--help"], { encoding: "utf8" });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    forceLocalSupport = output.includes("--force-local");
  } catch {
    // 连 --help 都跑不了：保守地认为不支持，走不需要该参数的分支。
    forceLocalSupport = false;
  }
  return forceLocalSupport;
}

/** 仅供测试重置探测缓存。 */
export function resetForceLocalSupportCache() {
  forceLocalSupport = null;
}

export function extractPrebuiltArchive({ archivePath, archiveExt, extractDir, cwd }) {
  mkdirSync(extractDir, { recursive: true });
  if (archiveExt === "zip") {
    if (process.platform === "win32") {
      // PowerShell 7 的 Expand-Archive 在部分 .NET 运行时上会调用不存在的三参数
      // ExtractToDirectory 重载；直接使用两参数 ZipFile API，并先清空目标目录。
      rmSync(extractDir, { recursive: true, force: true });
      runCommand("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${archivePath.replaceAll("'", "''")}', '${extractDir.replaceAll("'", "''")}')`,
      ]);
      return;
    }

    runCommand("unzip", ["-q", archivePath, "-d", extractDir], { cwd });
    return;
  }

  const tarCwd = cwd ?? process.cwd();
  const archiveArg = resolveTarArchiveArg(archivePath, tarCwd);
  // 只有「需要」且「tar 支持」时才加：bsdtar 收到这个参数会直接报错退出，
  // 那会把一次本来能成功的解包变成构建失败。
  const forceLocal = needsForceLocal(archiveArg) && tarSupportsForceLocal();
  runCommand(
    "tar",
    [
      "-xzf",
      archiveArg,
      ...(forceLocal ? ["--force-local"] : []),
      "-C",
      toTarPosixPath(extractDir),
    ],
    { cwd: tarCwd },
  );
}

export function findPrebuiltBinary(rootDir, binaryName) {
  const entries = readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const nested = findPrebuiltBinary(fullPath, binaryName);
      if (nested) return nested;
      continue;
    }

    if (entry.isFile() && entry.name === binaryName) return fullPath;
  }

  return undefined;
}

export function assertPrebuiltArchiveSha256(expectedSha256) {
  const normalizedExpectedSha256 = String(expectedSha256 ?? "")
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{64}$/u.test(normalizedExpectedSha256)) {
    throw new Error("missing prebuilt archive SHA-256");
  }
  return normalizedExpectedSha256;
}

export function verifyPrebuiltArchiveSha256(archivePath, expectedSha256) {
  const normalizedExpectedSha256 = assertPrebuiltArchiveSha256(expectedSha256);
  const actualSha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  if (actualSha256 !== normalizedExpectedSha256) {
    throw new Error(
      `Archive SHA-256 mismatch: expected ${normalizedExpectedSha256}, received ${actualSha256}`,
    );
  }
}

export async function extractPrebuiltBinary({
  archiveExt,
  archivePath,
  archiveSha256,
  binaryName,
  binaryPath,
  cwd,
  targetPlatform,
  validateBinary,
}) {
  verifyPrebuiltArchiveSha256(archivePath, archiveSha256);
  mkdirSync(dirname(binaryPath), { recursive: true });
  mkdirSync(tmpdir(), { recursive: true });
  const tempDir = mkdtempSync(join(tmpdir(), "zcode-prebuilt-binary-"));
  const extractDir = join(tempDir, "extract");

  try {
    extractPrebuiltArchive({ archivePath, archiveExt, extractDir, cwd });
    const extractedBinaryPath = findPrebuiltBinary(extractDir, binaryName);
    if (!extractedBinaryPath) {
      throw new Error(`Failed to locate ${binaryName} in extracted archive`);
    }

    // foreign target 不能靠执行目标文件验真，必须在覆盖正式路径前校验临时产物。
    await validateBinary?.(extractedBinaryPath);
    copyFileSync(extractedBinaryPath, binaryPath);
    if (targetPlatform !== "win32") {
      chmodSync(binaryPath, 0o755);
    }
  } finally {
    // Bugfix: Windows 下解压产物可能被杀毒/索引器或尚未退出的解压子进程短暂持有句柄，
    // rmSync 立即删除会 EPERM，且 finally 里抛出的异常会掩盖真正的解压错误。
    // 带重试删除，失败时仅告警，让原始错误正常抛出。
    try {
      rmSync(tempDir, { force: true, recursive: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      console.warn(`[warn] 清理临时目录失败（可忽略）: ${tempDir}`);
      console.warn(`[warn] ${String(error)}`);
    }
  }
}
