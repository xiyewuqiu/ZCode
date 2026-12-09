import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "scripts/windows-runtime-host");
const binaryDigests = {
  "zcode-runtime-host.exe": "binary",
  "zcode-installer-process-helper.exe": "installerProcessHelper",
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function resolveRuntimeHostBuild(
  arch,
  hostPlatform = process.platform,
  compiler = process.env.ZCODE_WINDOWS_CXX,
) {
  if (arch !== "x64" && arch !== "arm64")
    throw new Error(`Unsupported runtime host architecture: ${arch}`);
  return {
    configureArgs:
      hostPlatform === "win32"
        ? ["-G", "Visual Studio 17 2022", "-A", arch === "arm64" ? "ARM64" : "x64"]
        : [
            "-DCMAKE_SYSTEM_NAME=Windows",
            `-DCMAKE_CXX_COMPILER=${compiler || (arch === "arm64" ? "aarch64-w64-mingw32-clang++" : "x86_64-w64-mingw32-g++")}`,
          ],
  };
}

export function verifyRuntimeHostPe(bytes, arch) {
  const header = bytes.length >= 64 ? bytes.readUInt32LE(60) : -1;
  if (
    bytes.toString("ascii", 0, 2) !== "MZ" ||
    header < 0 ||
    header + 6 > bytes.length ||
    bytes.toString("ascii", header, header + 4) !== "PE\0\0"
  ) {
    throw new Error("Invalid runtime host PE binary");
  }
  if (bytes.readUInt16LE(header + 4) !== (arch === "arm64" ? 0xaa64 : 0x8664))
    throw new Error("Runtime host architecture mismatch");
}

async function sourceDigest() {
  const hash = createHash("sha256");
  for (const name of ["main.cpp", "installer-process-helper.cpp", "CMakeLists.txt"])
    hash.update(await readFile(join(source, name)));
  return hash.digest("hex");
}

async function buildSourceDigests() {
  return {
    source: await sourceDigest(),
  };
}

function runtimeHostBinaries() {
  return Object.entries(binaryDigests);
}

function run(args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.env.CMAKE || "cmake", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolveRun() : reject(new Error(`Runtime host CMake failed: ${code}`)),
    );
  });
}

export async function isRuntimeHostReady(outputDir, arch) {
  try {
    const manifest = JSON.parse(await readFile(join(outputDir, "build.json"), "utf8"));
    for (const [key, value] of Object.entries(await buildSourceDigests())) {
      if (manifest[key] !== value) return false;
    }
    for (const [name, key] of runtimeHostBinaries()) {
      const bytes = await readFile(join(outputDir, name));
      verifyRuntimeHostPe(bytes, arch);
      if (manifest[key] !== digest(bytes)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function commandExists(command) {
  const result = spawnSync("where", [command], { stdio: "ignore", windowsHide: true });
  return result.status === 0;
}

function detectVisualStudio2022Installed() {
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const vswherePath = join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!existsSync(vswherePath)) return false;
  const result = spawnSync(
    vswherePath,
    ["-version", "[17.0,18.0)", "-products", "*", "-property", "installationPath"],
    { encoding: "utf8", windowsHide: true },
  );
  return result.status === 0 && result.stdout.trim().length > 0;
}

export function resolveLocalWindowsRuntimeHostPlan({
  arch,
  hasVs2022 = detectVisualStudio2022Installed(),
  hasNinja = commandExists("ninja"),
  hasMingwMake = commandExists("mingw32-make"),
  hasGxx = commandExists("g++"),
}) {
  if (hasVs2022) {
    return {
      ...resolveRuntimeHostBuild(arch, "win32"),
      multiConfig: true,
    };
  }
  if (arch === "x64" && hasGxx) {
    if (hasNinja) {
      return {
        configureArgs: ["-G", "Ninja", "-DCMAKE_CXX_COMPILER=g++"],
        multiConfig: false,
      };
    }
    if (hasMingwMake) {
      return {
        configureArgs: ["-G", "MinGW Makefiles", "-DCMAKE_CXX_COMPILER=g++"],
        multiConfig: false,
      };
    }
  }
  return {
    ...resolveRuntimeHostBuild(arch, "win32"),
    multiConfig: true,
  };
}

export async function buildRuntimeHost({ arch, outputDir }) {
  const plan =
    process.platform === "win32"
      ? resolveLocalWindowsRuntimeHostPlan({ arch })
      : { ...resolveRuntimeHostBuild(arch), multiConfig: false };
  const binaries = runtimeHostBinaries();
  const manifest = await buildSourceDigests();
  const work = await mkdtemp(join(tmpdir(), "zcode-runtime-host-"));
  try {
    await run(["-S", source, "-B", work, ...plan.configureArgs, "-DCMAKE_BUILD_TYPE=Release"]);
    await run([
      "--build",
      work,
      ...(plan.multiConfig ? ["--config", "Release"] : []),
      "--target",
      ...binaries.map(([name]) => name.slice(0, -4)),
    ]);
    const releaseDir = join(work, ...(plan.multiConfig ? ["Release"] : []));
    const outputs = await Promise.all(
      binaries.map(async ([name, key]) => {
        const bytes = await readFile(join(releaseDir, name));
        verifyRuntimeHostPe(bytes, arch);
        manifest[key] = digest(bytes);
        return [name, bytes];
      }),
    );
    await mkdir(outputDir, { recursive: true });
    for (const [name, bytes] of outputs) await writeFile(join(outputDir, name), bytes);
    await writeFile(join(outputDir, "build.json"), JSON.stringify(manifest));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const arch =
    args.find((arg) => arg.startsWith("--arch="))?.slice(7) ||
    process.env.ZCODE_TARGET_ARCH ||
    process.arch;
  const outputDir =
    args.find((arg) => arg.startsWith("--output-dir="))?.slice(13) ||
    join(root, "packages/desktop/bundled-tools", `win32-${arch}`, "runtime-host");
  if (!args.includes("--if-windows") || process.platform === "win32") {
    if (!args.includes("--ensure") || !(await isRuntimeHostReady(outputDir, arch))) {
      await buildRuntimeHost({ arch, outputDir });
    }
  }
}
