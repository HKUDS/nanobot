import { useEffect, useRef, useState } from "react";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import type { ChannelPluginPanelProps } from "@/channel-plugins/types";
import { useEditCompletion } from "@/components/settings/shared/useEditCompletion";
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
  autoSave = true,
) {
  const saved = defaultChannelFieldValues(fields, config);
  const signature = JSON.stringify(saved);
  const initial = () => ({ identity, signature, values: saved, touched: new Set<string>() });
  const [draft, setDraft] = useState(initial);
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const { values, touched } = draft;
  if (draft.identity !== identity) {
    setDraft(initial());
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
  function acknowledge() {
    setDraft((current) => {
      if (current.touched !== touched) return current;
      const values = { ...current.values };
      if (!autoSave) {
        for (const field of fields) if (field.secret) values[field.key] = "";
      }
      return { ...current, values, touched: new Set() };
    });
    if (!autoSave) setVisibleSecrets({});
  }
  function toggleSecret(key: string) {
    setVisibleSecrets((current) => ({ ...current, [key]: !current[key] }));
  }

  const dirty = touched.size > 0;
  const edits = useEditCompletion({ values, touched: [...touched] }, dirty, save, autoSave && enabled, identity);
  function reset() {
    setDraft({ identity, signature, values: defaultChannelFieldValues(fields, config), touched: new Set() });
    setVisibleSecrets({});
    edits.reset();
  }
  const commit = useRef(edits.commit);
  commit.current = edits.commit;
  useEffect(() => {
    onBeforeCloseChange?.(autoSave && dirty ? () => commit.current() : null);
    return () => onBeforeCloseChange?.(null);
  }, [autoSave, dirty, onBeforeCloseChange]);

  const { onChangeCapture, onFocusCapture, onBlurCapture } = edits;
  return {
    values, touched, dirty, change, acknowledge, reset, visibleSecrets, toggleSecret, edits,
    capture: autoSave ? { onChangeCapture, onFocusCapture, onBlurCapture } : {},
  };
}
