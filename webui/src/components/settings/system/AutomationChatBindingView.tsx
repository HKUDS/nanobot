import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChannelLogo, localizedChannelDisplayName } from "@/components/settings/channels/ChannelIdentity";
import { Button } from "@/components/ui/button";
import { DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { AutomationChat, AutomationChatsPayload, AutomationChatUpdate, NanobotFeatureInfo, SessionAutomationJob } from "@/lib/types";

export type ChangeAutomationChat = (job: SessionAutomationJob, values: AutomationChatUpdate) => Promise<void>;
export type AutomationChatNames = ReadonlyMap<string, { title: string; handle: string }>;

function ChatIdentity({ chat, title, showBrandLogos }: { chat: AutomationChat; title: string; showBrandLogos: boolean }) {
  const { t } = useTranslation();
  const { channel } = chat;
  const web = channel === "websocket";
  const feature: NanobotFeatureInfo = {
    name: channel, display_name: channel, type: "channel", enabled: true,
    installed: true, ready: true, status: "ready", install_supported: false, requires_restart: false,
  };
  feature.display_name = web ? t("settings.automations.chat.web") : localizedChannelDisplayName(feature, t);
  return <span className="flex min-w-0 items-center gap-2.5 text-start">
    <span aria-hidden className="relative h-6 w-6 shrink-0">
      {web ? <img src="/brand/nanobot_mark.svg" alt="" className="h-6 w-6" />
        : <span className="absolute left-0 top-0 origin-top-left scale-75"><ChannelLogo feature={feature} showBrandLogos={showBrandLogos} /></span>}
    </span>
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="break-words text-sm leading-5 [overflow-wrap:anywhere]">{title}</span>
      <span className="text-xs leading-4 text-muted-foreground">{feature.display_name}</span>
    </span>
  </span>;
}

export function AutomationChatBindingView({ job, data, loadError, chatNames, showBrandLogos, onSave, onSaved, onReload, onDraftStateChange, children }: {
  job: SessionAutomationJob;
  data: AutomationChatsPayload | null;
  loadError: boolean;
  chatNames?: AutomationChatNames;
  showBrandLogos: boolean;
  onSave: ChangeAutomationChat;
  onSaved: (target: AutomationChat) => void;
  onReload: () => void;
  onDraftStateChange?: (state: { dirty: boolean; saving: boolean }) => void;
  children: (picker: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const tx = (key: string, values?: Record<string, string>) => t(`settings.automations.chat.${key}`, values);
  type Binding = { target: AutomationChat; previous: AutomationChat };
  const [draft, setDraft] = useState<Binding & { revision: string; message: string; editingMessage?: boolean } | null>(null);
  const [{ saving, error }, setSubmission] = useState<{ saving: boolean; error?: string }>({ saving: false });
  const [saved, setSaved] = useState<Binding | null>(null);
  const messageErrorId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  useEffect(() => {
    if (data) setSaved(previous => previous?.target.id === data.current?.id ? previous : null);
  }, [data]);
  const reviewing = draft !== null;
  useEffect(() => {
    onDraftStateChange?.({ dirty: reviewing, saving });
  }, [reviewing, saving, onDraftStateChange]);
  useEffect(() => () => {
    onDraftStateChange?.({ dirty: false, saving: false });
  }, [onDraftStateChange]);
  const locked = saving || Boolean(job.state.pending);
  const stale = !data || data.revision !== job.chat_binding_revision;
  const pickerDisabled = locked || !data?.chats.length || loadError || (!reviewing && stale);
  useEffect(() => {
    if (reviewing) heading.current?.focus();
  }, [reviewing]);
  useEffect(() => {
    if (!reviewing && !pickerDisabled && returning.current) {
      trigger.current?.focus(); returning.current = false;
    }
  }, [reviewing, pickerDisabled]);
  const back = () => { returning.current = true; setDraft(null); };
  const current = data?.current;
  const origin = current ?? { id: "current", title: job.origin?.title || tx("current"), channel: job.origin?.channel || "websocket" };
  const counts = new Map<string, number>();
  for (const chat of data?.chats ?? []) {
    const title = chatNames?.get(chat.id)?.title ?? chat.title;
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  const chatTitle = (chat: AutomationChat) => {
    const name = chatNames?.get(chat.id);
    if (!name) return chat.title;
    return (counts.get(name.title) ?? 0) > 1 ? `${name.title} (@${name.handle})` : name.title;
  };
  const identity = (chat: AutomationChat) => <ChatIdentity chat={chat} title={chatTitle(chat)} showBrandLogos={showBrandLogos} />;
  const available = (target: AutomationChat) => data?.chats.some(chat => chat.id === target.id && !chat.unavailable);
  const targetUnavailable = draft && data && !available(draft.target);
  const messageEmpty = !draft?.message.trim();
  const saveDisabled = locked || !!targetUnavailable || messageEmpty;
  const problem = error || (targetUnavailable && tx("unavailable"));
  function review(target: AutomationChat) {
    setSubmission({ saving: false });
    setDraft(previous => previous ? { ...previous, target } : {
      target, previous: origin, revision: job.chat_binding_revision!, message: job.payload.message,
    });
  }
  const selection = draft?.target ?? origin;
  const label = tx(reviewing ? "new" : "label");
  const select = <Select value={selection.id} disabled={pickerDisabled} onValueChange={id => {
    const target = data?.chats.find(chat => chat.id === id);
    if (target && !target.unavailable && id !== current?.id) review(target);
  }}>
    <SelectTrigger ref={reviewing ? undefined : trigger} aria-label={label} aria-busy={!loadError && stale}
      className="h-auto min-h-14 w-full py-2 disabled:opacity-100 disabled:[&>svg]:opacity-40 [&>span:first-child]:min-w-0 [&>span:first-child]:flex-1 [&>span:first-child]:text-start">
      <SelectValue>{identity(selection)}</SelectValue>
    </SelectTrigger>
    <SelectContent>
      {!current ? <SelectItem value={origin.id} disabled>{identity(origin)}</SelectItem> : null}
      {data?.chats.map(chat => <SelectItem key={chat.id} value={chat.id} textValue={`${chatTitle(chat)} ${chat.channel}`}
        disabled={chat.unavailable || (reviewing && chat.id === current?.id)}
        className="h-auto min-h-11 py-2 [&>span:first-child]:min-w-0 [&>span:first-child]:max-w-[calc(100vw-5rem)] [&>span:first-child]:w-full">{identity(chat)}</SelectItem>)}
    </SelectContent>
  </Select>;
  const picker = (details?: ReactNode) => <div className="space-y-2">
    <p className="text-[13px] font-medium">{label}</p>
    {select}
    {details}
  </div>;
  const save = async () => {
    if (!draft || saveDisabled) return;
    setSubmission({ saving: true });
    try {
      await onSave(job, { target_id: draft.target.id, revision: draft.revision, message: draft.message });
      onSaved(draft.target);
      setSaved({ target: draft.target, previous: draft.previous });
      back();
      setSubmission({ saving: false });
    } catch (cause) {
      const reasons: Record<string, string> = {
        automation_chat_conflict: "conflict", automation_chat_busy: "schedulerBusy",
        automation_chat_unavailable: "unavailable",
      };
      setSubmission({ saving: false, error: tx(cause instanceof Error ? reasons[cause.message] ?? "failed" : "failed") });
    }
  };
  return (
    <BlurMorph contentKey={draft ? "review" : "detail"} variant="block" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {!draft ? children(picker(<>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <p role={saved ? "status" : undefined} className="text-[12px] leading-5 text-muted-foreground">
            {job.state.pending ? tx("busy") : saved ? tx("saved", { chat: chatTitle(saved.target) }) : tx("hint")}
          </p>
          {saved && current?.id === saved.target.id && available(saved.previous) ? (
            <Button variant="link" size="sm" className="h-11 justify-start whitespace-normal p-0 text-start text-[12px] sm:h-auto" disabled={pickerDisabled}
              onClick={() => review(saved.previous)}>{tx("changeBack", { chat: chatTitle(saved.previous) })}</Button>
          ) : null}
        </div>
        {loadError ? <Button variant="link" size="sm" onClick={onReload}>{tx("retry")}</Button> : null}
        {data && data.chats.length <= (current ? 1 : 0) ? <p className="text-[12px] leading-5 text-muted-foreground">{tx("available")}</p> : null}
      </>)) : <>
        <DialogHeader chrome showCloseButton className="pb-4">
          <DialogTitle ref={heading} tabIndex={-1} className="break-words text-lg font-medium leading-snug tracking-normal outline-none">{tx("change")}</DialogTitle>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-6 [text-wrap:pretty]">
          <div className="space-y-3">
            <div role="group" aria-label={tx("previous")} className="flex min-w-0 items-center gap-3 pb-1 text-muted-foreground">
              <span className="shrink-0 text-[12px]">{tx("previous")}</span>
              {identity(draft.previous)}
            </div>
            {picker()}
          </div>
          <div className="space-y-1">
            <p className="text-[13px] leading-5">{tx("effect")}</p>
            <p className="text-[12px] leading-5 text-muted-foreground">{tx("history")}</p>
          </div>
          <div className="space-y-2 rounded-control border border-border/60 bg-muted/35 px-3.5 py-3">
            <div className="flex items-center justify-between gap-3">
              <p className="text-[12px] text-muted-foreground">{tx("message")}</p>
              {!draft.editingMessage ? <Button variant="link" size="sm" disabled={saving}
                className="-my-1.5 h-7 shrink-0 p-0 text-[12px]"
                onClick={() => setDraft({ ...draft, editingMessage: true })}>{tx("editInstructions")}</Button> : null}
            </div>
            <BlurMorph contentKey={draft.editingMessage ? "edit" : "preview"} variant="block">
              {draft.editingMessage ? <>
                <Textarea autoFocus aria-label={tx("message")} rows={3} value={draft.message} disabled={saving}
                  aria-invalid={messageEmpty || undefined}
                  aria-describedby={messageEmpty ? messageErrorId : undefined}
                  onChange={event => setDraft({ ...draft, message: event.target.value })}
                  className={`min-h-20 resize-y text-base leading-6 sm:text-[13px] sm:leading-5${messageEmpty ? " border-destructive/70 focus-visible:border-destructive focus-visible:ring-destructive/25" : ""}`} />
                {messageEmpty ? (
                  <p id={messageErrorId} role="alert" className="mt-2 text-[12px] leading-5 text-destructive">
                    {t("settings.automations.validation.messageRequired", { defaultValue: "Enter a task message." })}
                  </p>
                ) : (
                  <p className="mt-2 text-[12px] leading-5 text-muted-foreground">{tx("editInstructionsHint")}</p>
                )}
              </> : <p className="whitespace-pre-wrap break-words text-[13px] leading-5 [overflow-wrap:anywhere]">{draft.message}</p>}
            </BlurMorph>
          </div>
          <p className="text-[12px] leading-5 text-muted-foreground">{tx("review")}</p>
          <AnimatedPresencePanel open={!!problem}>
            {problem ? <p role="alert" className="text-[12px] leading-5 text-destructive">{problem}</p> : null}
          </AnimatedPresencePanel>
        </div>
        <DialogFooter chrome className="mt-4 flex-row justify-end">
          <Button variant="ghost" size="sm" disabled={saving} className="h-auto min-h-11 min-w-0 whitespace-normal font-normal text-muted-foreground sm:min-h-9" onClick={back}>{t("settings.automations.cancel")}</Button>
          <Button size="sm" className="grid h-auto min-h-11 min-w-0 whitespace-normal sm:min-h-9" disabled={saveDisabled} aria-busy={saving} onClick={() => void save()}>
            <span className="col-start-1 row-start-1" aria-hidden={saving || undefined} style={saving ? { visibility: "hidden" } : undefined}>{tx(draft.editingMessage ? "saveAndChange" : "confirm")}</span>
            <span className="col-start-1 row-start-1" aria-hidden={!saving || undefined} style={!saving ? { visibility: "hidden" } : undefined}>{tx("saving")}</span>
          </Button>
        </DialogFooter>
      </>}
    </BlurMorph>
  );
}
