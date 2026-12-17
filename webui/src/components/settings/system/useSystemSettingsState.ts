import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { ToolsCatalog } from "@/lib/tools-catalog-cache";

import type { AutomationFilter } from "@/components/settings/system/AutomationsSettings";
import {
  DEFAULT_CUSTOM_MCP_FORM,
  type CustomMcpForm,
} from "@/components/settings/system/AppsSettings";
import type {
  AutomationsPayload,
  McpOAuthFlowPayload,
  NanobotFeatureInfo,
  NanobotFeaturesPayload,
  SessionAutomationJob,
} from "@/lib/types";

export type NanobotFeatureInstallRequest = {
  feature: NanobotFeatureInfo;
  installOnly: boolean;
};

export function hasActionKey(actionKey: string | null, expected: string): boolean {
  if (!actionKey) return false;
  return actionKey === expected || actionKey.split("\n").includes(expected);
}

export function hasActionPrefix(actionKey: string | null, prefix: string): boolean {
  if (!actionKey) return false;
  return actionKey.split("\n").some((entry) => entry.startsWith(prefix));
}

export function actionKeyItemName(key: string): string {
  const sep = key.indexOf(":");
  return sep >= 0 ? key.slice(sep + 1) : key;
}

const activeAppsCatalogRetryHandlers: Array<() => void> = [];

export function registerAppsCatalogRetry(handler: () => void): () => void {
  activeAppsCatalogRetryHandlers.push(handler);
  return () => {
    const index = activeAppsCatalogRetryHandlers.lastIndexOf(handler);
    if (index >= 0) activeAppsCatalogRetryHandlers.splice(index, 1);
  };
}

export function retryActiveAppsCatalog(): void {
  activeAppsCatalogRetryHandlers.at(-1)?.();
}

let activeNanobotFeatureErrorOwner: string | null = null;

export function setNanobotFeatureErrorOwner(owner: string | null): void {
  activeNanobotFeatureErrorOwner = owner;
}

export function getNanobotFeatureErrorOwner(): string | null {
  return activeNanobotFeatureErrorOwner;
}

export function useSystemSettingsState(toolsCatalog: ToolsCatalog) {
  const { cliApps, mcpPresets, invalidation: toolsCatalogInvalidation } = useSyncExternalStore(toolsCatalog.subscribe, toolsCatalog.getSnapshot);
  const { setCliApps, setMcpPresets } = toolsCatalog;
  const [nanobotFeatures, setNanobotFeatures] = useState<NanobotFeaturesPayload | null>(null);
  const [confirmedAutomations, setAutomations] = useState<AutomationsPayload | null>(null);
  const automationRevision = useRef(0);
  const [automationPreview, setAutomationPreview] = useState<{ id: string; apply: (job: SessionAutomationJob) => SessionAutomationJob | null } | null>(null);
  const automations = useMemo(() => !confirmedAutomations || !automationPreview ? confirmedAutomations : {
    jobs: confirmedAutomations.jobs.flatMap(job => job.id !== automationPreview.id ? job : automationPreview.apply(job) ?? []),
  }, [confirmedAutomations, automationPreview]);
  const [cliAppsLoading, setCliAppsLoading] = useState(true);
  const [nanobotFeaturesLoading, setNanobotFeaturesLoading] = useState(true);
  const [mcpPresetsLoading, setMcpPresetsLoading] = useState(true);
  const [automationsLoading, setAutomationsLoading] = useState(true);
  const [cliAppsActions, setCliAppsActions] = useState<string[]>([]);
  const cliAppsActionsRef = useRef<string[]>([]);
  const cliAppsAction = cliAppsActions.length ? cliAppsActions.join("\n") : null;
  const setCliAppsAction = useCallback((value: string | null) => {
    const next = value ? value.split("\n").filter(Boolean) : [];
    cliAppsActionsRef.current = next;
    setCliAppsActions(next);
  }, []);
  const addCliAppsAction = useCallback((key: string): boolean => {
    const item = actionKeyItemName(key);
    if (cliAppsActionsRef.current.some((entry) => actionKeyItemName(entry) === item)) return false;
    const next = [...cliAppsActionsRef.current, key];
    cliAppsActionsRef.current = next;
    setCliAppsActions(next);
    return true;
  }, []);
  const removeCliAppsAction = useCallback((key: string) => {
    const next = cliAppsActionsRef.current.filter((entry) => entry !== key);
    if (next.length === cliAppsActionsRef.current.length) return;
    cliAppsActionsRef.current = next;
    setCliAppsActions(next);
  }, []);
  const [nanobotFeatureAction, setNanobotFeatureAction] = useState<string | null>(null);
  const nanobotFeatureActionRef = useRef<string | null>(null);
  const [nanobotFeatureConfirm, setNanobotFeatureConfirm] =
    useState<NanobotFeatureInstallRequest | null>(null);
  const [mcpPresetActions, setMcpPresetActions] = useState<string[]>([]);
  const mcpPresetActionsRef = useRef<string[]>([]);
  const mcpPresetAction = mcpPresetActions.length ? mcpPresetActions.join("\n") : null;
  const setMcpPresetAction = useCallback((value: string | null) => {
    const next = value ? value.split("\n").filter(Boolean) : [];
    mcpPresetActionsRef.current = next;
    setMcpPresetActions(next);
  }, []);
  const addMcpPresetAction = useCallback((key: string): boolean => {
    const item = actionKeyItemName(key);
    if (mcpPresetActionsRef.current.some((entry) => actionKeyItemName(entry) === item)) return false;
    const next = [...mcpPresetActionsRef.current, key];
    mcpPresetActionsRef.current = next;
    setMcpPresetActions(next);
    return true;
  }, []);
  const removeMcpPresetAction = useCallback((key: string) => {
    const next = mcpPresetActionsRef.current.filter((entry) => entry !== key);
    if (next.length === mcpPresetActionsRef.current.length) return;
    mcpPresetActionsRef.current = next;
    setMcpPresetActions(next);
  }, []);
  const [mcpOAuthFlow, setMcpOAuthFlow] = useState<McpOAuthFlowPayload | null>(null);
  const mcpOAuthFlowRef = useRef<McpOAuthFlowPayload | null>(null);
  const mcpOAuthPopupRef = useRef<Window | null>(null);
  const mcpOAuthNavigatedUrlRef = useRef<string | null>(null);
  const mcpOAuthAbortRef = useRef<AbortController | null>(null);
  const mcpOAuthPollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const [mcpOAuthPopupBlocked, setMcpOAuthPopupBlocked] = useState(false);
  const [mcpOAuthCallbackUrl, setMcpOAuthCallbackUrl] = useState("");
  const [mcpOAuthCompleting, setMcpOAuthCompleting] = useState(false);
  const [mcpOAuthCallbackError, setMcpOAuthCallbackError] = useState<string | null>(null);
  const [appsQuery, setAppsQuery] = useState("");
  const [automationsFilter, setAutomationsFilter] = useState<AutomationFilter>("all");
  const [cliAppsMessage, setCliAppsMessage] = useState<string | null>(null);
  const [cliAppsError, setCliAppsError] = useState<string | null>(null);
  const [nanobotFeaturesError, setNanobotFeaturesError] = useState<string | null>(null);
  const [cliAppsFocusName, setCliAppsFocusName] = useState<string | null>(null);
  const [mcpMessage, setMcpMessage] = useState<string | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [automationsError, setAutomationsError] = useState<string | null>(null);
  const [automationDialogError, setAutomationDialogError] = useState<string | null>(null);
  const [automationAction, setAutomationAction] = useState<string | null>(null);
  const [automationPendingEdit, setAutomationPendingEdit] =
    useState<SessionAutomationJob | null>(null);
  const [mcpFieldValues, setMcpFieldValues] = useState<Record<string, Record<string, string>>>({});
  const [customMcpForm, setCustomMcpForm] = useState<CustomMcpForm>(DEFAULT_CUSTOM_MCP_FORM);
  const [mcpConfigImport, setMcpConfigImport] = useState("");

  return {
    toolsCatalog,
    toolsCatalogInvalidation,
    appsQuery,
    automationAction,
    automationPendingEdit,
    automations,
    automationsError,
    automationsFilter,
    automationsLoading,
    cliApps,
    cliAppsAction,
    cliAppsError,
    cliAppsFocusName,
    cliAppsLoading,
    cliAppsMessage,
    customMcpForm,
    mcpConfigImport,
    mcpError,
    mcpFieldValues,
    mcpMessage,
    mcpOAuthAbortRef,
    mcpOAuthCallbackError,
    mcpOAuthCallbackUrl,
    mcpOAuthCompleting,
    mcpOAuthFlow,
    mcpOAuthFlowRef,
    mcpOAuthNavigatedUrlRef,
    mcpOAuthPollTimerRef,
    mcpOAuthPopupBlocked,
    mcpOAuthPopupRef,
    mcpPresetAction,
    mountedRef,
    mcpPresets,
    mcpPresetsLoading,
    nanobotFeatureAction,
    nanobotFeatureActionRef,
    nanobotFeatureConfirm,
    nanobotFeatures,
    nanobotFeaturesError,
    nanobotFeaturesLoading,
    addCliAppsAction,
    removeCliAppsAction,
    addMcpPresetAction,
    removeMcpPresetAction,
    setAppsQuery,
    setAutomationAction,
    setAutomationPendingEdit,
    setAutomations,
    automationRevision,
    setAutomationPreview,
    setAutomationsError,
    automationDialogError,
    setAutomationDialogError,
    setAutomationsFilter,
    setAutomationsLoading,
    setCliApps,
    setCliAppsAction,
    setCliAppsError,
    setCliAppsFocusName,
    setCliAppsLoading,
    setCliAppsMessage,
    setCustomMcpForm,
    setMcpConfigImport,
    setMcpError,
    setMcpFieldValues,
    setMcpMessage,
    setMcpOAuthCallbackError,
    setMcpOAuthCallbackUrl,
    setMcpOAuthCompleting,
    setMcpOAuthFlow,
    setMcpOAuthPopupBlocked,
    setMcpPresetAction,
    setMcpPresets,
    setMcpPresetsLoading,
    setNanobotFeatureAction,
    setNanobotFeatureConfirm,
    setNanobotFeatures,
    setNanobotFeaturesError,
    setNanobotFeaturesLoading,
  };
}

export type SystemSettingsState = ReturnType<typeof useSystemSettingsState>;
