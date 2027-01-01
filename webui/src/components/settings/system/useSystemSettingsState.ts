import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { DEFAULT_CUSTOM_MCP_FORM, type CustomMcpForm } from "./AppsSettings";
import type { AutomationFilter } from "./AutomationsSettings";
import { actionKeyItemName } from "./systemSettingsHelpers";
import { settingsRevisits } from "@/lib/settings-revisits";
import type { ToolsCatalog } from "@/lib/tools-catalog-cache";
import type {
  AutomationsPayload, McpOAuthFlowPayload, NanobotFeatureInfo, NanobotFeaturesPayload, SessionAutomationJob,
} from "@/lib/types";

type Preview = { id: string; apply: (job: SessionAutomationJob) => SessionAutomationJob | null };
interface SystemStatus {
  nanobotFeatures: NanobotFeaturesPayload | null;
  nanobotFeaturesLoading: boolean;
  nanobotFeaturesError: string | null;
  nanobotFeatureConfirm: { feature: NanobotFeatureInfo; installOnly: boolean } | null;
  automations: AutomationsPayload | null;
  automationsLoading: boolean;
  automationsError: string | null;
  automationPendingEdit: SessionAutomationJob | null;
  automationDialogError: string | null;
  automationAction: string | null;
  preview: Preview | null;
}

export const emptyCallback = { mcpOAuthCallbackUrl: "", mcpOAuthCompleting: false, mcpOAuthCallbackError: null };
interface AppsStatus {
  cliAppsLoading: boolean;
  cliMessage: string | null;
  cliError: string | null;
  cliFocusName: string | null;
  mcpPresetsLoading: boolean;
  mcpMessage: string | null;
  mcpError: string | null;
  mcpOAuthFlow: McpOAuthFlowPayload | null;
  mcpOAuthPopupBlocked: boolean;
  mcpOAuthCompleting: boolean;
  mcpOAuthCallbackUrl: string;
  mcpOAuthCallbackError: string | null;
}

// Check ownership synchronously, including two actions in the same React batch.
function useActions(item = actionKeyItemName) {
  const active = useRef(new Map<string, string>());
  const [key, publish] = useState<string | null>(null);
  const sync = () => publish([...active.current.values()].join("\n") || null);
  return {
    key,
    begin(action: string) {
      if (active.current.has(item(action))) return false;
      active.current.set(item(action), action);
      sync();
      return true;
    },
    end(action: string) {
      if (active.current.get(item(action)) !== action) return;
      active.current.delete(item(action));
      sync();
    },
  };
}

interface Visit {
  mounted: boolean;
  automationRevision: number;
  flow: McpOAuthFlowPayload | null;
  poll?: number;
  popup?: Window | null;
  navigatedUrl?: string;
}

export function useSystemSettingsState(toolsCatalog: ToolsCatalog, client: object) {
  const catalog = useSyncExternalStore(toolsCatalog.subscribe, toolsCatalog.getSnapshot);
  const visit = useRef<Visit>({ mounted: true, automationRevision: 0, flow: null }).current;
  useEffect(() => {
    visit.mounted = true;
    return () => {
      visit.mounted = false;
      visit.flow = null;
      window.clearTimeout(visit.poll);
    };
  }, [visit]);

  type Patch = Partial<SystemStatus> | ((s: SystemStatus) => Partial<SystemStatus>);
  const [status, update] = useReducer((prev: SystemStatus, patch: Patch) => ({
    ...prev, ...(typeof patch === "function" ? patch(prev) : patch),
  }), client, (host): SystemStatus => {
    const automations = settingsRevisits(host).automations?.data ?? null;
    return {
      automations, automationsLoading: !automations, automationsError: null,
      automationPendingEdit: null, automationDialogError: null, automationAction: null, preview: null,
      nanobotFeatures: null, nanobotFeaturesLoading: true, nanobotFeaturesError: null, nanobotFeatureConfirm: null,
    };
  });
  const { automations, preview } = status;
  const projected = useMemo(() => !automations || !preview ? automations : {
    jobs: automations.jobs.flatMap(job => job.id !== preview.id ? job : preview.apply(job) ?? []),
  }, [automations, preview]);
  const [apps, updateApps] = useReducer((prev: AppsStatus, patch: Partial<AppsStatus>) => ({ ...prev, ...patch }), {
    cliAppsLoading: true, cliMessage: null, cliError: null, cliFocusName: null,
    mcpPresetsLoading: true, mcpMessage: null, mcpError: null,
    mcpOAuthFlow: null, mcpOAuthPopupBlocked: false, ...emptyCallback,
  });
  const [automationsFilter, setAutomationsFilter] = useState<AutomationFilter>("all");
  const [appsQuery, setAppsQuery] = useState("");
  const [mcpFieldValues, setMcpFieldValues] = useState<Record<string, Record<string, string>>>({});
  const [customMcpForm, setCustomMcpForm] = useState<CustomMcpForm>(DEFAULT_CUSTOM_MCP_FORM);
  const [mcpConfigImport, setMcpConfigImport] = useState("");
  const features = useActions(() => "features");
  const cli = useActions();
  const mcp = useActions();

  return {
    ...status, ...apps, ...catalog, visit, toolsCatalog, update, updateApps,
    automations: projected, automationsFilter, setAutomationsFilter,
    features, nanobotFeatureAction: features.key, cli, mcp,
    appsQuery, setAppsQuery, apps,
    mcpFieldValues, setMcpFieldValues, customMcpForm, setCustomMcpForm, mcpConfigImport, setMcpConfigImport,
  };
}

export type SystemSettingsState = ReturnType<typeof useSystemSettingsState>;
