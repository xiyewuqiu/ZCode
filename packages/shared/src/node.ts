/**
 * Node-only shared utilities.
 *
 * This subpath must not be imported by renderer/browser bundles.
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { BlockList, isIP } from "node:net";
import { homedir, userInfo } from "node:os";

export const ZCODE_CONTEXT_INDEX_ROOT_ENV = "ZCODE_CONTEXT_INDEX_ROOT";

/**
 * 解析 Host、CLI 和 TUI 共享的上下文索引根目录（不含单工作区 hash 子目录）。
 * 显式索引根优先；否则与 Host getDataBaseDir 一样按数据根、HOME、homedir() 回退。
 * TODO：根迁移需要 Host 原子发布新根并通知驻留进程重绑；不能靠探测旧库位置推断当前根。
 */
export function resolveSharedContextIndexRootDir(options?: {
  contextIndexRoot?: string | null;
  dataBaseDir?: string | null;
  env?: Record<string, string | undefined>;
}): string {
  const env = options?.env ?? process.env;
  const explicit = options?.contextIndexRoot?.trim() || env[ZCODE_CONTEXT_INDEX_ROOT_ENV]?.trim();
  if (explicit) {
    return resolve(explicit);
  }
  const baseDir =
    options?.dataBaseDir?.trim() || env.ZCODE_DATA_BASE_DIR?.trim() || env.HOME?.trim() || homedir();
  return join(resolve(baseDir), ".zcode", "v2", "context-index");
}

/** Server 展示系统用户；容器的数字 UID 无需在 passwd 中有名称条目。 */
export function resolveServerOsUser(): string {
  try {
    return userInfo().username;
  } catch (error) {
    // Docker 的数字 UID 可能没有 passwd 条目，userInfo 会抛错并阻断 Core ready。
    // 此字段只用于展示；用有效 UID 保持 userInfo 的用户语义，其他系统错误仍由调用方处理。
    if (
      error instanceof Error &&
      "info" in error &&
      typeof error.info === "object" &&
      error.info !== null &&
      "code" in error.info &&
      error.info.code === "ENOENT" &&
      "syscall" in error.info &&
      error.info.syscall === "uv_os_get_passwd" &&
      typeof process.geteuid === "function"
    ) {
      return `uid:${process.geteuid()}`;
    }
    throw error;
  }
}

export {
  discoverWindowsGitBash,
  type WindowsGitBashDiscoveryOptions,
  type WindowsGitBashInstallation,
} from "./node/windowsGitBashDiscovery/contract.js";

export { acquireFileLock } from "./node/atomicFileLock.js";
export { createNodeNetworkCapture, withoutNetworkCapture } from "./node/networkCapture.js";
export {
  GEN_UI_OUTPUT_ROOT_ENV,
  GEN_UI_OUTPUT_DIRECTORY,
  getGenUiOutputDirectory,
} from "./node/genUiPaths.js";
export { scanOfficialPluginCacheRoots } from "./node/officialPluginCache.js";
export {
  atomicWritePrivateTextFile,
  backupCorruptFile,
  withFileLock,
  withCredentialFileRead,
  withCredentialFileMutation,
  withCredentialGeneration,
  captureCredentialFileGuard,
  type CredentialFileGuard,
  type SharedFileLockOptions,
} from "./node/privateFilePersistence.js";
export {
  createNodeSelfResourceSampler,
  NODE_SELF_RESOURCE_SAMPLE_INTERVAL_MS,
  type NodeSelfResourceSampler,
  type NodeSelfResourceSamplerOptions,
} from "./node/nodeSelfResourceTelemetry.js";

// ============================================================
// 路径包含判定（唯一实现）
// ============================================================

/**
 * `path` 严格位于 `root` 之内（不包含 `root` 自身）。
 *
 * 修复原因（安全）：仓库里至少有 3 处手写同一个判断——commandsService、skillsService、
 * subagentsService 各写一份，写法还互不相同：有的只查 `startsWith("..")`，
 * 有的额外查 `` `..${sep}` ``，只有一处查了 `isAbsolute`。这类判定漏掉任何一种形态
 * 就是路径穿越的绕过入口。统一到这里后修一处即全场生效。
 *
 * 四个必须排除的形态：空串（root 自身）、`..`（父目录）、
 * 以 `` `..${sep}` `` 开头（祖先目录）、绝对路径（Windows 跨盘符时 relative 直接回绝对路径）。
 */
export function isPathWithin(root: string, path: string): boolean {
  const relativePath = relative(resolve(root), resolve(path));
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

// ============================================================
// 公网出口 IP 判定（唯一实现）
// ============================================================

/**
 * 修复原因（安全）：Bot 附件下载必须拦截回调方给出的本机/内网目标，但这条链路在
 * `@zcode/services` 里，而 `@zcode/services` 不依赖 CLI 树（`@zcode/adapters`、
 * `@zcode/contracts`），无法直接复用 `adapters/src/http/public-egress-policy.ts`。
 * 同一份安全策略抄两遍等于制造两个 owner，任一处漏改就是绕过入口；因此把 CIDR 判定
 * 下沉到 Host 与 CLI 都能合法依赖的 `@zcode/shared/node`，由 `@zcode/contracts` 原样
 * 再导出，CLI 侧公开 API 与行为保持不变。
 */
export type IpAddressVersion = 0 | 4 | 6;

export interface PublicEgressIpBlockReason {
  reason: string;
  version: IpAddressVersion;
}

interface BlockedPublicEgressIpRange {
  address: string;
  family: "ipv4" | "ipv6";
  prefix: number;
  reason: string;
}

const BLOCKED_PUBLIC_EGRESS_IP_RANGES: BlockedPublicEgressIpRange[] = [
  { address: "0.0.0.0", family: "ipv4", prefix: 8, reason: "unspecified IPv4 address" },
  { address: "10.0.0.0", family: "ipv4", prefix: 8, reason: "private IPv4 address" },
  { address: "127.0.0.0", family: "ipv4", prefix: 8, reason: "loopback IPv4 address" },
  {
    address: "100.64.0.0",
    family: "ipv4",
    prefix: 10,
    reason: "carrier-grade NAT IPv4 address",
  },
  { address: "169.254.0.0", family: "ipv4", prefix: 16, reason: "link-local IPv4 address" },
  { address: "172.16.0.0", family: "ipv4", prefix: 12, reason: "private IPv4 address" },
  { address: "192.168.0.0", family: "ipv4", prefix: 16, reason: "private IPv4 address" },
  {
    address: "192.0.0.0",
    family: "ipv4",
    prefix: 24,
    reason: "IETF protocol assignment IPv4 address",
  },
  { address: "198.18.0.0", family: "ipv4", prefix: 15, reason: "benchmark IPv4 address" },
  { address: "224.0.0.0", family: "ipv4", prefix: 4, reason: "multicast IPv4 address" },
  { address: "240.0.0.0", family: "ipv4", prefix: 4, reason: "reserved IPv4 address" },
  { address: "::", family: "ipv6", prefix: 128, reason: "unspecified IPv6 address" },
  { address: "::1", family: "ipv6", prefix: 128, reason: "loopback IPv6 address" },
  { address: "fc00::", family: "ipv6", prefix: 7, reason: "unique-local IPv6 address" },
  { address: "fe80::", family: "ipv6", prefix: 10, reason: "link-local IPv6 address" },
  { address: "ff00::", family: "ipv6", prefix: 8, reason: "multicast IPv6 address" },
];

const BLOCKED_PUBLIC_EGRESS_IP_BLOCK_LISTS = BLOCKED_PUBLIC_EGRESS_IP_RANGES.map((range) => {
  const blockList = new BlockList();
  blockList.addSubnet(range.address, range.prefix, range.family);
  return { ...range, blockList };
});

export function normalizeIpAddressLiteral(value: string): string {
  return value.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
}

export function getIpAddressVersion(value: string): IpAddressVersion {
  return isIP(normalizeIpAddressLiteral(value)) as IpAddressVersion;
}

export function getPublicEgressIpBlockReason(value: string): PublicEgressIpBlockReason | undefined {
  const normalized = normalizeIpAddressLiteral(value);
  const version = isIP(normalized) as IpAddressVersion;
  if (version === 0) {
    return { reason: "not an IP address", version };
  }

  const family = version === 4 ? "ipv4" : "ipv6";
  // BlockList 按 CIDR 匹配时能覆盖 IPv4-mapped IPv6，
  // 避免手写正则漏掉 ::ffff:7f00:1 这类标准化后的 loopback 表示。
  for (const range of BLOCKED_PUBLIC_EGRESS_IP_BLOCK_LISTS) {
    if (range.blockList.check(normalized, family)) {
      return { reason: range.reason, version };
    }
  }

  return undefined;
}
