import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, posix, sep, win32 } from "node:path";
import { create as createTar } from "tar";
import type { ServerTarget } from "../runtime/manifest.js";
import { resolveHostTarCommand } from "./tarCommand.js";

export async function runPackagingCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<void> {
  if (command === "tar") {
    const [flag, file, ...paths] = args;
    if (flag !== "-czf" || !file || paths.length === 0) {
      throw new Error("POSIX packaging requires tar -czf <archive> <paths...>");
    }
    // Windows chmod 无法保留 POSIX 执行位；必须在归档中按发行布局写权限，
    // 否则 SSH 上传成功后仍在执行 bootstrap 时以 126 失败。portable 同时排除宿主 xattr。
    await createTar(
      {
        cwd,
        file,
        gzip: true,
        portable: true,
        onWriteEntry(entry) {
          const path = entry.path
            .replaceAll("\\", "/")
            .replace(/^(?:\.\/|zcode-server-[^/]+\/)/u, "");
          const executable =
            path === "bin/zcode" ||
            path === "runtime/node" ||
            /^runtime\/tools\/(?:bfs\/bfs|ripgrep\/rg|ugrep\/ugrep)$/u.test(path) ||
            /^runtime\/node_modules\/node-pty\/prebuilds\/[^/]+\/spawn-helper$/u.test(path);
          if (executable && entry.type === "File" && entry.stat) entry.stat.mode = 0o755;
        },
      },
      paths,
    );
    return;
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    // Bug 原因：Windows runner 的 PATH 可能优先命中 Git Bash GNU tar，且系统没有
    // Info-ZIP；Windows zip 继续使用 System32 bsdtar。
    const useWindowsTarForZip = command === "zip" && process.platform === "win32";
    const resolvedCommand = useWindowsTarForZip ? resolveHostTarCommand() : command;
    const commandArgs = useWindowsTarForZip ? ["-acf", ...args.slice(1)] : [...args];
    const child = spawn(resolvedCommand, commandArgs, {
      cwd,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else
        rejectPromise(
          new Error(
            `${resolvedCommand} ${commandArgs.join(" ")} exited with code ${code ?? "null"}`,
          ),
        );
    });
  });
}

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relativePath = entry.name;
    const absolutePath = join(root, relativePath);
    if (entry.isDirectory()) {
      for (const nested of await listFiles(absolutePath)) files.push(join(relativePath, nested));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files.sort();
}

export async function hashPaths(
  root: string,
  paths: readonly string[],
  target?: ServerTarget,
): Promise<{ sha256: string; sizeBytes: number }> {
  // componentCache 按目标原生路径排序，再统一用斜杠计算摘要。不能把 Windows 构建机的
  // 反斜杠写入摘要，也不能让跨平台构建时目录与同名前缀文件的先后次序发生变化。
  const windows = target ? target.startsWith("win32-") : process.platform === "win32";
  const targetPath = windows ? win32 : posix;
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for (const relativePath of [...paths].sort()) {
    const absolutePath = join(root, relativePath);
    const pathStat = await stat(absolutePath);
    const files = pathStat.isDirectory()
      ? (await listFiles(absolutePath)).map((file) => targetPath.join(relativePath, ...file.split(sep)))
      : [relativePath];
    for (const file of files.sort()) {
      const normalizedFile = file.split(targetPath.sep).join("/");
      const contents = await readFile(join(root, normalizedFile));
      hash.update(`${normalizedFile}\0`);
      hash.update(contents);
      sizeBytes += contents.byteLength;
    }
  }
  return { sha256: hash.digest("hex"), sizeBytes };
}

export async function createComponentArchive(
  releaseDir: string,
  outputDir: string,
  target: ServerTarget,
  id: string,
  paths: readonly string[],
  expectedSha256: string,
): Promise<{ archivePath: string; sha256: string; sizeBytes: number }> {
  // 多个目标可并行组包；临时目录由本次调用独占，不能共用或清空其它目标的组件。
  const staging = await mkdtemp(join(outputDir, `.component-${target}-${id}-`));
  const componentRoot = join(staging, "payload");
  try {
    for (const relativePath of paths) {
      const targetPath = join(componentRoot, relativePath);
      await mkdir(dirname(targetPath), { recursive: true });
      await cp(join(releaseDir, relativePath), targetPath, { recursive: true, dereference: true });
    }
    // 复核真正送给归档器的副本。清单登记后被删除或替换的文件不能静默漏发。
    const info = await hashPaths(componentRoot, paths, target);
    if (info.sha256 !== expectedSha256) throw new Error(`Component changed during staging: ${id}`);
    const extension = target.startsWith("win32-") ? "zip" : "tar.gz";
    const name = `${id}-${info.sha256}.${extension}`;
    const temporary = join(staging, name);
    const archivePath = join(outputDir, "components", target, name);
    if (extension === "zip") {
      await runPackagingCommand("zip", ["-qr", temporary, "."], componentRoot);
    } else {
      await runPackagingCommand("tar", ["-czf", temporary, "."], componentRoot);
    }
    await mkdir(dirname(archivePath), { recursive: true });
    await rename(temporary, archivePath);
    return { archivePath, ...info };
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
}
