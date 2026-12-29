import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, X } from "@/icons";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { AnimatedPresencePanel, ShakeBox } from "@/components/ui/motion-primitives";
// An inline edit owns its draft until unmount. A dialog can reopen or switch titles in place.
export function useRenameField(title: string, placeholder: string, open?: boolean, allowEmpty = false) {
  const { t } = useTranslation();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const source = open ? title : open;
  const [draft, setDraft] = useState({ source, value: title, attempts: 0 });
  if (source !== draft.source) setDraft(open ? { source, value: title, attempts: 0 } : { ...draft, source });
  const trimmed = draft.value.trim();
  const empty = !allowEmpty && !trimmed;
  const invalid = empty && draft.attempts > 0;
  const validate = () => {
    if (!empty) return true;
    setDraft(current => ({ ...current, attempts: current.attempts + 1 }));
    input.current?.focus();
    return false;
  };
  const field = (actions?: ReactNode) => <>
    <label htmlFor={id} className={actions ? "sr-only" : "block text-xs font-medium text-foreground"}>{placeholder}</label>
    <ShakeBox trigger={draft.attempts} className={actions ? "flex min-w-0 items-center gap-0.5" : undefined}>
      <Input id={id} ref={input} placeholder={placeholder} maxLength={160}
        className={actions ? "h-7 min-w-0 flex-1 rounded-md border-sidebar-border bg-sidebar px-1.5 py-0 text-[13px]" : undefined}
        aria-invalid={invalid} aria-describedby={invalid ? `${id}-error` : undefined}
        value={draft.value} onChange={e => setDraft({ ...draft, value: e.target.value })}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} />
      {actions}
    </ShakeBox>
    <AnimatedPresencePanel open={invalid}>
      {invalid && <p id={`${id}-error`} role="alert" className={actions
        ? "mt-1 px-1.5 py-0.5 text-[11px] leading-4 text-destructive shadow-sm" : "text-xs leading-5 text-destructive"}>
        {t("common.nameRequired", "Enter a name.")}
      </p>}
    </AnimatedPresencePanel>
  </>;
  return { input, composing, trimmed, changed: trimmed !== title.trim(), validate, field };
}
type CloseReason = "save" | "cancel" | "outside";
const actionClass = "touch-target inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md disabled:opacity-40";
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
export function SidebarTopicRename({ title, onSave, onClose }: {
  title: string; onSave: (title: string) => void; onClose: (reason: CloseReason) => void;
}) {
  const { t } = useTranslation();
  const { input, composing, trimmed, changed, validate, field } = useRenameField(title, t("chat.renamePlaceholder"));
  const form = useRef<HTMLFormElement>(null);
  const finished = useRef(false);
  const finish = (reason: CloseReason) => {
    if (finished.current || (reason === "save" && !validate())) return;
    finished.current = true;
    if (changed && (reason === "save" || (reason === "outside" && !composing.current && trimmed))) onSave(trimmed);
    onClose(reason === "save" && !changed ? "cancel" : reason);
  };
  const latest = useRef(finish);
  latest.current = finish;
  useEffect(() => {
    input.current?.focus(); input.current?.select();
    const outside = (e: PointerEvent) => {
      if (form.current && !(e.target instanceof Node && form.current.contains(e.target))) latest.current("outside");
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [input]);
  return <form ref={form} data-sidebar-topic-rename className="min-w-0 flex-1 py-0.5"
    onSubmit={e => { e.preventDefault(); finish("save"); }}
    onBlur={({ relatedTarget, currentTarget }) => { if (relatedTarget instanceof Node && !currentTarget.contains(relatedTarget)) finish("outside"); }}
    onClick={stop} onPointerDown={stop} onContextMenu={stop}
    onKeyDown={e => {
      e.stopPropagation();
      const ime = composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;
      if (e.key === "Enter" && e.target === input.current) { e.preventDefault(); if (!ime) finish("save"); }
      else if (e.key === "Escape" && !ime) { e.preventDefault(); finish("cancel"); }
    }}>
    {field(<>
      <button type="submit" aria-label={t("chat.renameSave")} className={`${actionClass} text-sidebar-foreground`}><Check className="h-3.5 w-3.5" aria-hidden /></button>
      <button type="button" aria-label={t("common.cancel")} onClick={() => finish("cancel")} className={`${actionClass} text-sidebar-muted-foreground`}><X className="h-3.5 w-3.5" aria-hidden /></button>
    </>)}
  </form>;
}
