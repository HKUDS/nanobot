import { useId, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Scrollbar } from "@/components/ui/scrollbar";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { AgentProfile } from "@/lib/endpoints/agents";
import { cn } from "@/lib/utils";

const INHERIT_PRESET = "__inherit__";

export type AgentFormTarget =
  | { kind: "create"; agent?: undefined }
  | { kind: "edit" | "newWork"; agent: AgentProfile };

export function AgentForm({ target, agents, presets, busy, offline, onClose, onSave, onStart }: {
  target: AgentFormTarget;
  agents: AgentProfile[];
  presets?: string[];
  busy: boolean;
  offline: boolean;
  onClose: () => void;
  onSave: (agent: Partial<AgentProfile>) => void;
  onStart: (id: string, options: { title?: string; workspace?: string }) => void;
}) {
  const { t } = useTranslation();
  const { kind, agent } = target;
  const work = kind === "newWork";
  const nameId = useId();
  const nameErrorId = useId();
  const presetId = useId();
  const allowRemoteId = useId();
  const shareUserId = useId();

  const [name, setName] = useState(agent?.name ?? "");
  const [modelPreset, setModelPreset] = useState(agent?.model_preset ?? "");
  const [allowRemote, setAllowRemote] = useState(agent?.allow_remote ?? false);
  const [shareUser, setShareUser] = useState(agent?.share_user ?? false);

  const presetOptions = useMemo(() => Array.from(new Set([
    ...(presets ?? []).map(item => item.trim()).filter(Boolean),
    ...(agent?.model_preset?.trim() ? [agent.model_preset.trim()] : []),
  ])), [agent?.model_preset, presets]);

  const invalid = /[\s@[\]]/.test(name) || agents.some(other => other.id !== agent?.id
    && other.name.toLowerCase() === name.toLowerCase());

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || offline) return;
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? "").trim();
    const workspace = text("workspace");
    if (work) {
      const title = text("title");
      onStart(agent.id, { ...(title && { title }), ...(workspace && { workspace }) });
      return;
    }
    if (invalid || !name) return;
    const names = (key: string) => text(key).split(/[,，\n]/).map(item => item.trim()).filter(Boolean);
    onSave({
      ...(agent && { id: agent.id }),
      name,
      description: text("description"),
      instructions: text("instructions"),
      workspace: workspace || null,
      model_preset: modelPreset.trim() || null,
      disabled_tools: names("disabled_tools"),
      disabled_skills: names("disabled_skills"),
      allow_remote: allowRemote,
      share_user: shareUser,
    });
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        padding="none"
        className={cn("flex max-h-[90dvh] flex-col overflow-hidden", work ? "max-w-md" : "max-w-xl")}
      >
        <DialogHeader chrome>
          <DialogTitle className="break-words">{t(`namedAgents.${kind}`)}{work && ` (${agent.name})`}</DialogTitle>
        </DialogHeader>
        <form className="flex min-h-0 flex-1 flex-col overflow-hidden text-sm" onSubmit={submit}>
          <div className="relative min-h-0 flex-1 space-y-3.5 overflow-y-auto overscroll-contain px-6 pb-4 pt-1">
            <Scrollbar />
            {work ? (
              <div className="grid grid-cols-1 gap-3">
                <label className="grid grid-cols-1 gap-1 font-medium">
                  {t("namedAgents.workTitle")}
                  <Input name="title" disabled={busy} className="h-9 font-normal" />
                </label>
                <label className="grid grid-cols-1 gap-1 font-medium">
                  {t("namedAgents.workspace")}
                  <Input
                    name="workspace"
                    dir="ltr"
                    disabled={busy}
                    defaultValue=""
                    placeholder={agent.workspace || t("namedAgents.inherit")}
                    className="h-9 font-normal"
                  />
                </label>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3">
                  <div className="grid grid-cols-1 gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor={nameId} className="font-medium">{t("namedAgents.name")}</label>
                      {name && !invalid && (
                        <code
                          data-testid="agent-mention-preview"
                          className="max-w-[55%] truncate rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                        >
                          @[{name}]
                        </code>
                      )}
                    </div>
                    <Input
                      id={nameId}
                      required
                      maxLength={64}
                      autoComplete="off"
                      disabled={busy}
                      value={name}
                      onChange={e => setName(e.target.value)}
                      aria-invalid={invalid}
                      aria-describedby={invalid ? nameErrorId : undefined}
                      placeholder={t("namedAgents.nameHint")}
                      className={cn("h-9", invalid && "border-destructive")}
                    />
                    {invalid && (
                      <p id={nameErrorId} role="alert" className="text-xs text-destructive">
                        {t("namedAgents.nameHint")}
                      </p>
                    )}
                  </div>
                  <label className="grid grid-cols-1 gap-1 font-medium">
                    {t("namedAgents.description")}
                    <Input name="description" maxLength={2048} disabled={busy} defaultValue={agent?.description} className="h-9 font-normal" />
                  </label>
                  <label className="grid grid-cols-1 gap-1 font-medium">
                    {t("namedAgents.instructions")}
                    <Textarea name="instructions" rows={3} maxLength={32768} disabled={busy} defaultValue={agent?.instructions} className="font-normal" />
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 border-t border-border/55 pt-3 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
                  <div className="grid grid-cols-1 gap-1">
                    <label htmlFor={presetId} className="font-medium">{t("namedAgents.preset")}</label>
                    {presetOptions.length > 0 ? (
                      <Select
                        value={modelPreset || INHERIT_PRESET}
                        onValueChange={value => setModelPreset(value === INHERIT_PRESET ? "" : value)}
                        disabled={busy}
                      >
                        <SelectTrigger id={presetId} aria-label={t("namedAgents.preset")} className="h-9 w-full rounded-full px-4">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={INHERIT_PRESET}>{t("namedAgents.inherit")}</SelectItem>
                          {presetOptions.map(option => (
                            <SelectItem key={option} value={option}>{option}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Input
                        id={presetId}
                        disabled={busy}
                        value={modelPreset}
                        onChange={e => setModelPreset(e.target.value)}
                        placeholder={t("namedAgents.inherit")}
                        className="h-9"
                      />
                    )}
                  </div>
                  <label className="grid grid-cols-1 gap-1 font-medium">
                    {t("namedAgents.workspace")}
                    <Input
                      name="workspace"
                      dir="ltr"
                      disabled={busy}
                      defaultValue={agent?.workspace ?? ""}
                      placeholder={t("namedAgents.inherit")}
                      className="h-9 font-normal"
                    />
                  </label>
                </div>

                <div className="space-y-3 border-t border-border/55 pt-3">
                  <div className="grid grid-cols-1 gap-3">
                    <label className="grid grid-cols-1 gap-1 font-medium">
                      {t("namedAgents.disabledTools")}
                      <Input
                        name="disabled_tools"
                        disabled={busy}
                        defaultValue={agent?.disabled_tools.join(", ")}
                        placeholder={t("namedAgents.listHint")}
                        className="h-9 font-normal"
                      />
                    </label>
                    <label className="grid grid-cols-1 gap-1 font-medium">
                      {t("namedAgents.disabledSkills")}
                      <Input
                        name="disabled_skills"
                        disabled={busy}
                        defaultValue={agent?.disabled_skills.join(", ")}
                        placeholder={t("namedAgents.listHint")}
                        className="h-9 font-normal"
                      />
                    </label>
                  </div>

                  <div className="space-y-1.5">
                    <div
                      onClick={event => {
                        if (busy || (event.target as HTMLElement).closest("button, label")) return;
                        setAllowRemote(value => !value);
                      }}
                      className={cn(
                        "flex min-h-10 items-center justify-between gap-3 rounded-xl border border-border/65 bg-background/60 px-3.5 py-2 transition-colors",
                        busy ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-muted/40",
                      )}
                    >
                      <label htmlFor={allowRemoteId} className={cn("min-w-0 flex-1 leading-snug", !busy && "cursor-pointer")}>
                        {t("namedAgents.allowRemote")}
                      </label>
                      <ToggleButton
                        id={allowRemoteId}
                        checked={allowRemote}
                        disabled={busy}
                        onChange={setAllowRemote}
                        label={t("namedAgents.allowRemote")}
                      />
                    </div>
                    <div
                      onClick={event => {
                        if (busy || (event.target as HTMLElement).closest("button, label")) return;
                        setShareUser(value => !value);
                      }}
                      className={cn(
                        "flex min-h-10 items-center justify-between gap-3 rounded-xl border border-border/65 bg-background/60 px-3.5 py-2 transition-colors",
                        busy ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-muted/40",
                      )}
                    >
                      <label htmlFor={shareUserId} className={cn("min-w-0 flex-1 leading-snug", !busy && "cursor-pointer")}>
                        {t("namedAgents.shareUser")}
                      </label>
                      <ToggleButton
                        id={shareUserId}
                        checked={shareUser}
                        disabled={busy}
                        onChange={setShareUser}
                        label={t("namedAgents.shareUser")}
                      />
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
          <DialogFooter chrome className="justify-end">
            <DialogClose asChild>
              <Button type="button" variant="ghost" disabled={busy}>{t("common.cancel")}</Button>
            </DialogClose>
            <Button type="submit" disabled={busy || offline || (!work && (invalid || !name))}>
              {t(work ? "namedAgents.start" : "namedAgents.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
