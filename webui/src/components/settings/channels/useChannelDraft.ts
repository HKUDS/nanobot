import { useEffect, useRef, useState } from "react";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import type { ChannelPluginPanelProps } from "@/channel-plugins/types";
import { useEditCompletion } from "@/components/settings/shared/useEditCompletion";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import { defaultChannelFieldValues } from "./CredentialForm";

type Values = Record<string, string>;

/** A feature and each of its instances have independent, revisioned form edits. */
export function useChannelDraft(
  identity: string,
  fields: ChannelConfigField[],
  config: Values | undefined,
  onBeforeCloseChange: ChannelPluginPanelProps["onBeforeCloseChange"],
  save: () => Promise<boolean>,
  enabled = true,
) {
  // Never put secret drafts in the autosave snapshot, including its revision signature.
  const ordinary = fields.filter(field => !field.secret);
  const saved = defaultChannelFieldValues(ordinary, config);
  const [secrets, setSecrets] = useState<Values>({});
  const [savingSecret, setSavingSecret] = useState<string>();
  const pendingSecrets = Object.values(secrets).some(value => value.trim());
  const signature = JSON.stringify(saved);
  const initial = () => ({ identity, signature, values: saved, touched: new Set<string>() });
  const [draft, setDraft] = useState(initial);
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const { values, touched } = draft;
  if (draft.identity !== identity) {
    setDraft(initial());
    setSecrets({});
    setVisibleSecrets({});
  } else if (draft.signature !== signature) {
    // A refresh can arrive while a later edit is still in focus.
    for (const key of touched) saved[key] = values[key];
    setDraft({ ...draft, signature, values: saved });
  }

  function change(patch: Values) {
    setDraft((current) => ({
      ...current,
      values: { ...current.values, ...patch },
      touched: new Set([...current.touched, ...Object.keys(patch)]),
    }));
  }
  function changeField(key: string, value: string) {
    if (!fields.some(field => field.key === key && field.secret)) return change({ [key]: value });
    setSecrets(current => ({ ...current, [key]: value }));
    if (!value) setVisibleSecrets(current => ({ ...current, [key]: false }));
  }
  function acknowledge() {
    setDraft((current) => current.touched === touched ? { ...current, touched: new Set() } : current);
  }
  function toggleSecret(key: string) {
    setVisibleSecrets((current) => ({ ...current, [key]: !current[key] }));
  }

  const dirty = touched.size > 0;
  const edits = useEditCompletion({ values, touched: [...touched] }, dirty, save, enabled, identity);
  async function saveSecret(key: string, write: (patch: Values) => Promise<void>) {
    const value = secrets[key];
    if (savingSecret || !value?.trim()) return;
    setSavingSecret(key);
    try {
      if (!await edits.commit()) return;
      await write({ [key]: value });
      setSecrets(current => current[key] === value ? { ...current, [key]: "" } : current);
      setVisibleSecrets(current => ({ ...current, [key]: false }));
    } finally {
      setSavingSecret(undefined);
    }
  }

  function discardSecrets() {
    setSecrets({});
    setVisibleSecrets({});
  }
  const guard = useUnsavedDialogGuard({ dirty: pendingSecrets, busy: !!savingSecret, onDiscard: discardSecrets });
  async function beforeClose() {
    if (savingSecret || !await edits.commit()) return false;
    if (!pendingSecrets) return true;
    return new Promise<boolean>(resolve => guard.requestDismiss(() => {
      discardSecrets();
      resolve(true);
    }, () => resolve(false)));
  }
  const close = useRef(beforeClose);
  close.current = beforeClose;
  const needsCommit = dirty || pendingSecrets || !!savingSecret;
  useEffect(() => {
    onBeforeCloseChange?.(needsCommit ? () => close.current() : null);
    return () => onBeforeCloseChange?.(null);
  }, [needsCommit, onBeforeCloseChange]);

  const { onChangeCapture, onFocusCapture, onBlurCapture } = edits;
  return {
    ordinary, values, touched, dirty, change, changeField, acknowledge, visibleSecrets, toggleSecret, edits,
    fieldValues: { ...values, ...secrets }, pendingSecrets, savingSecret, saveSecret, beforeClose, confirmation: guard.confirmation,
    capture: { onChangeCapture, onFocusCapture, onBlurCapture },
  };
}
