import { sourceServerResolveWorkspaceRequestSchema, sourceServerResolveWorkspaceResultSchema } from "@zcode/shared";
import type { ISourceServerWorkspaceService } from "./sourceServerWorkspace.js";

export function createSourceServerWorkspaceService(options: {
  defaultWorkspaceIdentity?: (workspacePath: string) => string;
  onResolved?: (mapping: { workspacePath: string; canonicalWorkspaceKey: string }) => void | Promise<void>;
} = {}): ISourceServerWorkspaceService {
  return {
    async resolveWorkspace(rawRequest) {
      const request = sourceServerResolveWorkspaceRequestSchema.parse(rawRequest);
      if (!options.defaultWorkspaceIdentity) throw new Error("Workspace resolution requires a trusted Source Server identity");
      const canonicalWorkspaceKey = options.defaultWorkspaceIdentity(request.workspacePath);
      const result = sourceServerResolveWorkspaceResultSchema.parse({ canonicalWorkspaceKey });
      await options.onResolved?.({ workspacePath: request.workspacePath, canonicalWorkspaceKey });
      return result;
    },
  };
}
