/**
 * context-engine-settings 标准调用示例。
 */
import type { ContextEngineSettingsSectionProps } from "./contract.js";

export function exampleContextEngineSettingsProps(
  workspacePath: string,
): ContextEngineSettingsSectionProps {
  return { workspacePath };
}
