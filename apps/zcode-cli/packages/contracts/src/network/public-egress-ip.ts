/**
 * 修复原因（安全，单 owner）：CIDR/IP 公网判定原本只存在于此文件，Host 侧
 * `@zcode/services` 无法依赖 CLI 树，Bot 附件下载只能要么放弃防护、要么抄一份策略。
 * 现在唯一实现下沉到 `@zcode/shared/node`（Host 与 CLI 都能合法依赖），这里原样再导出，
 * 保持 CLI 侧全部既有 import 与行为不变，同时杜绝两份策略各自演化的绕过风险。
 */
export {
  getIpAddressVersion,
  getPublicEgressIpBlockReason,
  normalizeIpAddressLiteral,
  type IpAddressVersion,
  type PublicEgressIpBlockReason,
} from "@zcode/shared/node";
