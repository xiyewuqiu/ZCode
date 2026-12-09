import {
  LOCAL_SCHEDULED_AUTOMATION_TEMPLATES,
  type ScheduledAutomationTemplate,
} from "@/settings/automationTemplateCatalog.js";

export interface AutomationTemplateCatalogState {
  scheduled: readonly ScheduledAutomationTemplate[];
}

export function useAutomationTemplates(): AutomationTemplateCatalogState {
  return {
    scheduled: LOCAL_SCHEDULED_AUTOMATION_TEMPLATES,
  };
}
