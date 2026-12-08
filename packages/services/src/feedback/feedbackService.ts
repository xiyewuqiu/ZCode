import type {
  ApiClient,
  CreateFeedbackTicketInput,
  FeedbackDeviceInfo,
  FeedbackTicketDetail,
} from "@zcode/shared";
import { ZCODE_BUILD_TIME, ZCODE_COMMIT, ZCODE_VERSION } from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
import { arch, platform, release, type as osType } from "node:os";

import type { LocalCredentialService } from "../credential/credentialService.js";
import type { IOAuthService } from "../oauth/oauth.js";
import type { FeedbackUploadProgress, IFeedbackService } from "./feedback.js";
import { cleanupLogArchive, prepareCompactLogArchive } from "./compactLogArchive.js";

export interface CreateFeedbackServiceOptions {
  credentialService: Pick<LocalCredentialService, "load" | "saveIfAbsent" | "deleteIfEquals">;
  oauthService: IOAuthService;
  apiClient: ApiClient;
  apiBaseUrl?: string;
  createFullLogArchive?: (
    sourceDir: string,
    options?: {
      onProgress?: (event: { processedBytes: number; totalBytes: number }) => void;
    },
  ) => Promise<{ path: string; size: number }>;
  revealPath?: (path: string) => Promise<void>;
}

function buildDeviceSnapshot(): FeedbackDeviceInfo {
  return {
    appVersion: ZCODE_VERSION,
    buildCommitId: ZCODE_COMMIT,
    buildTime: ZCODE_BUILD_TIME,
    nodeVersion: process.version,
    osType: osType(),
    osPlatform: platform(),
    osRelease: release(),
    osVersion: release(),
    osArch: arch(),
  };
}

const FEEDBACK_DISABLED = "Official feedback service is disabled";

/**
 * 官方反馈工单、附件上传（含 OSS 直传）与诊断上报已下线。
 * 返回的仍是 IFeedbackService：所有远端操作直接拒绝，日志打包/清理/定位保持本地可用。
 */
export function createFeedbackService(options: CreateFeedbackServiceOptions): IFeedbackService {
  const uploadProgressEmitters = new Map<string, Emitter<FeedbackUploadProgress>>();

  function getUploadProgressEmitter(id: string): Emitter<FeedbackUploadProgress> {
    const current = uploadProgressEmitters.get(id);
    if (current) return current;
    const emitter = new Emitter<FeedbackUploadProgress>({
      onDidRemoveLastListener: () => {
        uploadProgressEmitters.delete(id);
        emitter.dispose();
      },
    });
    uploadProgressEmitters.set(id, emitter);
    return emitter;
  }

  const reject = async (): Promise<never> => {
    throw new Error(FEEDBACK_DISABLED);
  };

  return {
    create: (_input: CreateFeedbackTicketInput) => reject(),
    cancelCreate: async (_operationId: string) => {},
    list: async () => ({ items: [], total: 0 }),
    get: async (_id: string): Promise<FeedbackTicketDetail> => reject(),
    comment: () => reject(),
    uploadAttachment: () => reject(),
    uploadAttachmentWithProgress: () => reject(),
    cancelUpload: async (_progressId: string) => {},
    onDynamicUploadProgress: (id) => getUploadProgressEmitter(id).event,
    uploadAttachmentData: () => reject(),
    attachLogsFromExport: () => reject(),
    getDeviceSnapshot: async () => buildDeviceSnapshot(),
    prepareCompactLogArchive: async (archiveOptions) => {
      const progressId = archiveOptions?.progressId;
      const progressEmitter = progressId ? getUploadProgressEmitter(progressId) : null;
      return prepareCompactLogArchive({
        full: archiveOptions?.full,
        createFullArchive: options.createFullLogArchive,
        onProgress: progressEmitter
          ? (event) => {
              progressEmitter.fire({
                id: progressId!,
                phase: "preparing",
                uploadedBytes: event.processedBytes,
                totalBytes: event.totalBytes,
              });
            }
          : undefined,
      });
    },
    cleanupPreparedLogArchive: (path) => cleanupLogArchive(path),
    revealLogArchive: async (path) => {
      if (options.revealPath) {
        await options.revealPath(path);
      }
    },
  };
}
