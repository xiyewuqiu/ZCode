import type { ICloudContentService } from "#src/cloud-content/cloudContent.js";

const CLOUD_CONTENT_DISABLED = "Official cloud content is disabled";

/**
 * 官方运营云内容（bundle 下载、本地缓存与临时 HTTP server）已下线。
 * 保留 ICloudContentService 形状与 disposeAllAndWait，避免宿主组装失败；
 * 不再创建 server、缓存目录、定时器或任何下载请求。
 */
export function createCloudContentService(_options: {
  cacheRoot: string;
  publishedAssets?: unknown;
}): ICloudContentService & { disposeAllAndWait(): Promise<void> } {
  return {
    async readPublishedMedia(): Promise<string> {
      throw new Error(CLOUD_CONTENT_DISABLED);
    },
    async prepare() {
      throw new Error(CLOUD_CONTENT_DISABLED);
    },
    async release() {},
    async disposeAllAndWait() {},
  };
}
