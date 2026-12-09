import type { IPlatformService, SaveFileRequest, SaveFileResult } from "@zcode/shared";

export type { IPlatformService, SaveFileRequest, SaveFileResult };

export type CreateWebPlatform = () => IPlatformService;
export type SaveBrowserFile = (request: SaveFileRequest) => Promise<SaveFileResult>;
