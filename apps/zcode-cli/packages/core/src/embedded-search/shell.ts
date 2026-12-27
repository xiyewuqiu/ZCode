import type { ExecutionShellSelection } from "@zcode/contracts";
import { isEmbeddedSearchBranchEnabled } from "./capability.js";

// provider-visible embedded branch 与执行层共享同一个门禁；shell selection 只决定是否支持 function 注入。
export function shouldInjectEmbeddedSearchBashPrelude(): boolean {
  return isEmbeddedSearchBranchEnabled();
}

export function supportsEmbeddedSearchShellSelection(
  selection: ExecutionShellSelection | undefined,
): boolean {
  return selection?.dialect === "posix" || selection?.dialect === "git-bash";
}
