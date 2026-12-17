#!/usr/bin/env node
/**
 * 校验打包产物里确实含有本次构建的代码。
 *
 * 实际事故：`build-inno-installer.mjs` 只消费已有的 `dist/win-unpacked`，自己不跑
 * electron-builder。`win-unpacked` 若残留上一轮产物，它会**原样打进新安装包**——
 * asar 时间戳还是十天前的，安装包文件名却是刚构建的。用户装完发现「什么都没变」，
 * 而构建日志全是 exit 0，没有任何一处报错。
 *
 * 这个脚本不看时间戳（时间戳会骗人），而是直接在 app.asar 字节里查找只在最新
 * 代码中存在的标记，用它们证明「打包内容 = 当前源码」。
 *
 * 用法：
 *   node scripts/verify-packaged-app.mjs [--archive <path>]
 * 默认检查 packages/desktop/dist/win-unpacked/resources/app.asar。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const archiveArgIndex = process.argv.indexOf("--archive");
const archive = resolve(
  root,
  archiveArgIndex >= 0
    ? process.argv[archiveArgIndex + 1]
    : "packages/desktop/dist/win-unpacked/resources/app.asar",
);

/**
 * 标记清单：每一条都必须是「只有当前源码才有的字符串」。
 *
 * 选取原则：不选泛泛的通用词（会被压缩器改名或本来就存在于旧版本），
 * 而是选本次新增的 i18n key、导出名与外部地址——它们在旧包里必然不存在。
 */
const MARKERS = [
  // 模型列表 UI（本次新增）
  ["远程模型搜索占位符", "搜索模型"],
  ["远程模型搜索空态", "没有匹配的模型"],
  ["模型列表汇总计数", "fetchRemoteModels.summary"],
  // 能力事实链路（本次新增）
  ["能力投影函数", "projectRemoteModelEntry"],
  ["模型 id 归一化", "normalizeModelIdForCatalog"],
  ["models.dev 目录地址", "models.dev/api.json"],
  // 能力字段（协议层）
  ["上下文窗口字段", "contextWindow"],
];

function fail(message) {
  console.error(`❌ ${message}`);
  process.exitCode = 1;
}

if (!existsSync(archive)) {
  fail(`找不到打包产物：${archive}\n   请先执行 electron-builder --win --dir。`);
  process.exit(1);
}

const bytes = readFileSync(archive);
const sizeMb = (bytes.length / 1024 / 1024).toFixed(1);
const mtime = statSync(archive).mtime.toISOString();

console.log(`archive: ${archive}`);
console.log(`size: ${sizeMb} MB`);
console.log(`mtime: ${mtime}\n`);

let missing = 0;
for (const [label, needle] of MARKERS) {
  const found = bytes.includes(Buffer.from(needle, "utf8"));
  console.log(`${found ? "✅" : "❌"} ${label} (${needle})`);
  if (!found) missing += 1;
}

if (missing > 0) {
  // 关键诊断：提醒「复用了旧 win-unpacked」这个最常见的成因。
  fail(
    `${missing}/${MARKERS.length} 项标记缺失。\n` +
      `   最常见成因：dist/win-unpacked 是上一轮残留，打包脚本直接复用了它。\n` +
      `   处理：rm -rf packages/desktop/dist/win-unpacked 后重新 electron-builder --win --dir。`,
  );
} else {
  console.log(`\n✅ 打包内容与当前源码一致（${MARKERS.length}/${MARKERS.length} 项标记命中）`);
}
