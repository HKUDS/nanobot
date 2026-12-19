import { useEffect, type Dispatch, type SetStateAction } from "react";

import type { ApplySettingsPayload } from "@/components/settings/contracts";
import { providerFormFromRow } from "@/components/settings/models/providerForm";
import { emitProviderToast } from "@/components/settings/models/providerToast";
import type { ModelSettingsState } from "@/components/settings/models/useModelSettingsState";
import { useToast } from "@/components/ui/toast";
import { cancelProviderOAuth, completeProviderOAuth } from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import type {
  ProviderOAuthCompletionResult,
  ProviderOAuthPending,
  SettingsPayload,
} from "@/lib/types";

function isProviderOAuthPending(
  payload: ProviderOAuthCompletionResult,
): payload is ProviderOAuthPending {
  return (payload as ProviderOAuthPending).status === "pending";
}

interface ProviderOAuthPollingOptions {
  state: ModelSettingsState;
  client: NanobotClient;
  applyPayload: ApplySettingsPayload;
  setError: Dispatch<SetStateAction<string | null>>;
  closeProviderOAuthFlow: (cancelPending?: boolean) => void;
}

export function useProviderOAuthPolling({
  state,
  client,
  applyPayload,
  setError,
  closeProviderOAuthFlow,
}: ProviderOAuthPollingOptions) {
  const {
    providerOAuthFlow,
    providerOAuthFlowRef,
  } = state;
  const showToast = useToast();

  useEffect(() => {
    if (!providerOAuthFlow) return;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const payload = await completeProviderOAuth(
          client,
          providerOAuthFlow.provider,
          providerOAuthFlow.flow_id,
        );
        if (
          cancelled
          || providerOAuthFlowRef.current?.flow_id !== providerOAuthFlow.flow_id
        ) return;
        if (isProviderOAuthPending(payload)) {
          timer = window.setTimeout(() => void poll(), 1000);
          return;
        }
        applyPayload(payload, { preserveAgentForm: true, preserveCapabilityForms: true });
        setError(null);
        closeProviderOAuthFlow(false);
      } catch (err) {
        if (
          cancelled
          || providerOAuthFlowRef.current?.flow_id !== providerOAuthFlow.flow_id
        ) return;
        const message = (err as Error).message;
        if (!emitProviderToast({
          tone: "error",
          message,
          dedupeKey: `settings:provider:oauth:${providerOAuthFlow.provider}`,
        }, showToast)) {
          setError(message);
        }
        closeProviderOAuthFlow();
      }
    };
    timer = window.setTimeout(() => void poll(), 1000);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      if (providerOAuthFlow.completion_input === "device_code"
        && providerOAuthFlowRef.current?.flow_id === providerOAuthFlow.flow_id) {
        providerOAuthFlowRef.current = null;
        void cancelProviderOAuth(client, providerOAuthFlow.provider, providerOAuthFlow.flow_id)
          .catch(() => {});
      }
    };
  }, [applyPayload, client, closeProviderOAuthFlow, providerOAuthFlow, setError, showToast]);
}

export function useProviderFormsSync(
  state: ModelSettingsState,
  settings: SettingsPayload | null,
) {
  const { setProviderForms } = state;

  useEffect(() => {
    if (!settings) return;
    setProviderForms((prev) => {
      const next: typeof prev = {};
      for (const provider of settings.providers) {
        next[provider.name] = prev[provider.name] ?? providerFormFromRow(provider);
      }
      return next;
    });
  }, [settings]);
}
