import type { ServiceAuthorityMode } from "@zcode/shared";

export type ZCodeAgentPresentationSurface = "desktop";

export interface ZCodeAgentPresentationHostFacts {
  serviceAuthorityMode?: ServiceAuthorityMode;
}

export function resolveZCodeAgentPresentationSurface(
  facts: ZCodeAgentPresentationHostFacts,
): ZCodeAgentPresentationSurface | undefined {
  // Desktop 呈现能力从 Host 的可信装配事实推导；普通 HTTP/manual app-server 保持 terminal。
  const isDesktopHost =
    facts.serviceAuthorityMode === "desktop-local" ||
    facts.serviceAuthorityMode === "desktop-attached-remote";
  return isDesktopHost ? "desktop" : undefined;
}
