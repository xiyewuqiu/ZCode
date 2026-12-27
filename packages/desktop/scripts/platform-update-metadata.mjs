// macOS / Linux 产物更新元数据生成。
//
// 输出与仓库既有桌面更新清单同形的 `latest-mac.yml` / `latest-linux.yml`（sha512 + size），
// 供后续 Release Candidate / 服务端 manifest 上传流程消费。
// 本切片不引入 electron-updater 依赖，也不伪造自动更新客户端或服务端发布链路：
// 生成逻辑只读产物文件、写本地元数据文件，不联网、不上传、不改 Windows 流程。
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  resolveExpectedPackageArtifactFileNames,
  resolvePackageArtifactExtension,
} from "./platform-package-formats.mjs";

const PRIMARY_FORMAT_BY_OS = {
  darwin: ["zip", "dmg"],
  linux: ["AppImage", "deb"],
};

function normalizeTargetOs(os) {
  const value = String(os ?? "").toLowerCase();
  if (value === "mac" || value === "macos" || value === "darwin" || value === "osx") {
    return "darwin";
  }
  if (value === "linux") return "linux";
  if (value === "win" || value === "windows" || value === "win32") {
    return "win32";
  }
  throw new Error(`Unsupported target OS for update metadata: ${os}`);
}

export function resolvePlatformUpdateMetadataFileName(os) {
  const targetOs = normalizeTargetOs(os);
  if (targetOs === "darwin") return "latest-mac.yml";
  if (targetOs === "linux") return "latest-linux.yml";
  return null;
}

// 仅作废本输出目录中本平台的派生清单，不碰其他平台、旧安装包或用户配置。
export async function clearPlatformUpdateMetadata(os, distDir) {
  const name = resolvePlatformUpdateMetadataFileName(os);
  if (name) await rm(resolve(distDir, name), { force: true });
}

async function computeSha512(filePath) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("base64");
}

function yamlSafeScalar(value) {
  // 文件名与版本号允许出现在 YAML 普通标量里；包含特殊字符时退回单引号。
  if (/^[A-Za-z0-9._+\-/][A-Za-z0-9._+\-/]*$/u.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * 生成 electron-updater 风格的清单文本。
 * files 列表包含所选格式的产物，path/sha512 指向主更新产物（zip 优先于 dmg，AppImage 优先于 deb）。
 */
export function renderPlatformUpdateMetadataYaml({
  version,
  artifacts,
  releaseDate = new Date().toISOString(),
  primaryFileName,
}) {
  if (artifacts.length === 0) {
    throw new Error("没有可写入更新元数据的平台产物");
  }
  const primary =
    artifacts.find((artifact) => artifact.fileName === primaryFileName) ?? artifacts[0];
  const lines = [
    `version: ${yamlSafeScalar(version)}`,
    "files:",
    ...artifacts.flatMap((artifact) => [
      `  - url: ${yamlSafeScalar(artifact.fileName)}`,
      `    sha512: ${artifact.sha512}`,
      `    size: ${artifact.size}`,
    ]),
    `path: ${yamlSafeScalar(primary.fileName)}`,
    `sha512: ${primary.sha512}`,
    `releaseDate: '${releaseDate}'`,
    "",
  ];
  return lines.join("\n");
}

export async function selectPlatformUpdateArtifacts({
  os,
  arch,
  formats,
  distDir,
  productName,
  version,
  envSuffix = "",
}) {
  const targetOs = normalizeTargetOs(os);
  const packageFormats = formats.filter((format) => resolvePackageArtifactExtension(targetOs, format));
  if (packageFormats.length === 0) {
    return [];
  }
  const expectedFiles = resolveExpectedPackageArtifactFileNames({
    os: targetOs,
    arch,
    formats: packageFormats,
    productName,
    version,
    envSuffix,
  });
  // existsSync 会把目录、空包和指向旧包的链接也当作成功产物，不能给它们生成更新清单。
  const primaryOrder = PRIMARY_FORMAT_BY_OS[targetOs] ?? [];
  const artifacts = [];
  for (const [index, fileName] of expectedFiles.entries()) {
    const filePath = resolve(distDir, fileName);
    const info = await lstat(filePath);
    if (!info.isFile() || !info.size) throw new Error(`无效的平台安装包: ${filePath}`);
    artifacts.push({
      format: packageFormats[index],
      fileName,
      size: info.size,
      sha512: await computeSha512(filePath),
    });
  }
  artifacts.sort(
    (left, right) =>
      primaryOrder.indexOf(left.format) - primaryOrder.indexOf(right.format),
  );
  return artifacts;
}

export async function writePlatformUpdateMetadata({
  os,
  arch,
  formats,
  distDir,
  productName,
  version,
  envSuffix = "",
  releaseDate = new Date().toISOString(),
}) {
  const targetOs = normalizeTargetOs(os);
  const metadataFileName = resolvePlatformUpdateMetadataFileName(targetOs);
  await clearPlatformUpdateMetadata(targetOs, distDir);
  const selectedPackageFormats = formats.filter((format) =>
    resolvePackageArtifactExtension(targetOs, format),
  );
  if (!metadataFileName || selectedPackageFormats.length === 0) {
    // 只选 dir（没有安装包文件）时不生成更新元数据，明确打印原因，不输出空清单。
    return {
      metadataFileName: null,
      metadataPath: null,
      artifacts: [],
      skippedReason: "当前格式仅包含 dir，无可写入更新元数据的安装包产物",
    };
  }

  const artifacts = await selectPlatformUpdateArtifacts({
    os: targetOs,
    formats: selectedPackageFormats,
    arch,
    distDir,
    productName,
    version,
    envSuffix,
  });
  const primaryOrder = PRIMARY_FORMAT_BY_OS[targetOs] ?? [];
  const primaryFileName =
    artifacts.find((artifact) => artifact.format === primaryOrder[0])?.fileName ??
    artifacts[0].fileName;
  const metadataPath = resolve(distDir, metadataFileName);
  // 只有完整清单才能占用 latest 文件名，失败时只清理本次临时文件。
  const temporaryPath = `${metadataPath}.${randomUUID()}.tmp`;
  try {
    const yaml = renderPlatformUpdateMetadataYaml({ version, artifacts, releaseDate, primaryFileName });
    await writeFile(temporaryPath, yaml, { flag: "wx" });
    await rename(temporaryPath, metadataPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return {
    metadataFileName,
    metadataPath,
    artifacts,
    skippedReason: null,
  };
}
