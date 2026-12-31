import { useEffect } from "react";
import type { ApplySettingsPayload } from "@/components/settings/contracts";
import { useToast } from "@/components/ui/toast";
import { cancelProviderOAuth, completeProviderOAuth } from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { SettingsPayload } from "@/lib/types";
import { emitProviderToast } from "./providerToast";
import type { ModelSettingsState } from "./useModelSettingsState";

export function useProviderOAuthPolling(options: {
  state: ModelSettingsState;
  client: NanobotClient;
  applyPayload: ApplySettingsPayload;
  setError: (error: string | null) => void;
  closeProviderOAuthFlow: (cancelPending?: boolean) => void;
}) {
  const { client, applyPayload, setError, closeProviderOAuthFlow } = options;
  const { providerOAuthFlow: flow, providerOAuthFlowRef: active } = options.state;
  const showToast = useToast();

  useEffect(() => {
    if (!flow) return;
    const { provider, flow_id } = flow;
    let cancelled = false;
    const current = () => !cancelled && active.current?.flow_id === flow_id;
    const poll = async () => {
      try {
        const result = await completeProviderOAuth(client, provider, flow_id);
        if (!current()) return;
        if ("status" in result) {
          timer = window.setTimeout(poll, 1000);
          return;
        }
        applyPayload(result);
        setError(null);
        closeProviderOAuthFlow(false);
      } catch (err) {
        if (!current()) return;
        const message = (err as Error).message;
        const dedupeKey = `settings:provider:oauth:${provider}`;
        if (!emitProviderToast({ tone: "error", message, dedupeKey }, showToast)) setError(message);
        closeProviderOAuthFlow();
      }
    };
    let timer = window.setTimeout(poll, 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (flow.completion_input === "device_code" && active.current?.flow_id === flow_id) {
        active.current = null;
        void cancelProviderOAuth(client, provider, flow_id).catch(() => {});
      }
    };
  }, [active, applyPayload, client, closeProviderOAuthFlow, flow, setError, showToast]);
}

export function useProviderFormsSync({ patchModel, providerDraft }: ModelSettingsState, settings: SettingsPayload | null) {
  const name = providerDraft?.name;
  useEffect(() => {
    if (name && settings && !settings.providers.some((row) => row.name === name)) patchModel({ providerDraft: null });
  }, [patchModel, name, settings]);
}
