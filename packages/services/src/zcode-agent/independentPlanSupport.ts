import { zcodeProtocolMethods, zcodeRuntimeCapabilitiesSchema } from "@zcode/shared";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";

type CapabilityClient = Pick<ZCodeProtocolClient, "request">;
type RuntimeCapabilities = ReturnType<typeof zcodeRuntimeCapabilitiesSchema.parse>;

// 单一连接级能力缓存：同一 CLI 进程生命周期内所有能力判定共用同一次 runtime/capabilities 探测；
// 失败时立即清理缓存以允许重试，并在冷启动握手取得能力快照后通过 seedDiscoveredCapabilities 预热。
const discoveredCapabilities = new WeakMap<object, Promise<RuntimeCapabilities>>();

export function seedDiscoveredCapabilities(
  client: CapabilityClient,
  capabilities: RuntimeCapabilities,
): void {
  discoveredCapabilities.set(client, Promise.resolve(capabilities));
}

function discoverCapabilities(client: CapabilityClient): Promise<RuntimeCapabilities> {
  let result = discoveredCapabilities.get(client);
  if (!result) {
    result = client
      .request(zcodeProtocolMethods.runtimeCapabilities, {}, zcodeRuntimeCapabilitiesSchema)
      .catch((cause: unknown) => {
        if (discoveredCapabilities.get(client) === result) {
          discoveredCapabilities.delete(client);
        }
        throw cause;
      });
    discoveredCapabilities.set(client, result);
  }
  return result;
}

function readOptionalCapabilities(client: CapabilityClient): Promise<Partial<RuntimeCapabilities>> {
  return discoverCapabilities(client).catch(() => ({}));
}

/** Host 更新不代表远端 CLI 已更新；旧 CLI 会剥掉 Plan 字段，必须在发送前确认执行端。 */
export function ensureIndependentPlanSupport(client: CapabilityClient): Promise<void> {
  return discoverCapabilities(client).then(
    (result) => {
      if (result.independentPlanState !== true) {
        throw new Error("proto.independentPlanUnsupported");
      }
    },
    (cause: unknown) => {
      throw new Error("proto.independentPlanUnsupported", { cause });
    },
  );
}

export async function supportsHistoryFirst(client: CapabilityClient): Promise<boolean> {
  return (await readOptionalCapabilities(client)).historyFirst === true;
}

export async function supportsPluginDiscoveryUi(client: CapabilityClient): Promise<boolean> {
  return (await readOptionalCapabilities(client)).pluginDiscoveryUi === true;
}

/** plugins/overview 的 includeExtensionSummary：旧 CLI 的参数 schema 是 strict，多一个键整条拒绝。 */
export async function supportsPluginExtensionSummary(client: CapabilityClient): Promise<boolean> {
  return (await readOptionalCapabilities(client)).pluginExtensionSummary === true;
}

/** 状态不能回退到拼接用户正文；不支持时保留草稿并拒绝发送。 */
export function ensureGenUiContextSupport(client: CapabilityClient): Promise<void> {
  return discoverCapabilities(client).then(
    (result) => {
      if (result.genUiContext !== true) {
        throw new Error("proto.genUiContextUnsupported");
      }
    },
    (cause: unknown) => {
      throw new Error("proto.genUiContextUnsupported", { cause });
    },
  );
}
