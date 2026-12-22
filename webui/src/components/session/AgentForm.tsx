import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { AgentProfile } from "@/lib/endpoints/agents";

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
  const presetList = useId();
  const [name, setName] = useState(agent?.name ?? "");
  const invalid = /[\s@\[\]]/.test(name) || agents.some(other => other.id !== agent?.id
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
      ...(agent && { id: agent.id }), name,
      description: text("description"), instructions: text("instructions"),
      workspace: workspace || null, model_preset: text("model_preset") || null,
      disabled_tools: names("disabled_tools"), disabled_skills: names("disabled_skills"),
      allow_remote: data.has("allow_remote"), share_user: data.has("share_user"),
    });
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent aria-describedby={undefined} className="max-h-full grid-cols-1 overflow-y-auto px-4 sm:px-6">
        <DialogHeader>
          <DialogTitle className="break-words">{t(`namedAgents.${kind}`)}{work && ` · ${agent.name}`}</DialogTitle>
        </DialogHeader>
        <form className="grid min-w-0 grid-cols-1 gap-4 text-sm [&_label]:grid-cols-1" onSubmit={submit}>
          {work ? (
            <label className="grid gap-1.5">{t("namedAgents.workTitle")}<Input name="title" /></label>
          ) : (
            <>
              <label className="grid gap-1.5">{t("namedAgents.name")}
                <Input required maxLength={64} autoComplete="off" value={name} onChange={e => setName(e.target.value)}
                  aria-invalid={invalid} placeholder={t("namedAgents.nameHint")} />
              </label>
              {invalid && <span role="alert" className="-mt-3 text-xs text-destructive">{t("namedAgents.nameHint")}</span>}
              <label className="grid gap-1.5">{t("namedAgents.description")}
                <Input name="description" maxLength={2048} defaultValue={agent?.description} />
              </label>
              <label className="grid gap-1.5">{t("namedAgents.instructions")}
                <Textarea name="instructions" rows={4} maxLength={32768} defaultValue={agent?.instructions} />
              </label>
            </>
          )}
          <label className="grid gap-1.5">{t("namedAgents.workspace")}
            <Input name="workspace" dir="ltr" defaultValue={work ? "" : agent?.workspace ?? ""}
              placeholder={(work && agent.workspace) || t("namedAgents.inherit")} />
          </label>
          {!work && <>
            <label className="grid gap-1.5">{t("namedAgents.preset")}
              <Input name="model_preset" list={presetList} defaultValue={agent?.model_preset ?? ""} placeholder={t("namedAgents.inherit")} />
            </label>
            <datalist id={presetList}>{presets?.map(name => <option key={name} value={name} />)}</datalist>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="grid gap-1.5">{t("namedAgents.disabledTools")}
                <Input name="disabled_tools" defaultValue={agent?.disabled_tools.join(", ")} placeholder={t("namedAgents.listHint")} />
              </label>
              <label className="grid gap-1.5">{t("namedAgents.disabledSkills")}
                <Input name="disabled_skills" defaultValue={agent?.disabled_skills.join(", ")} placeholder={t("namedAgents.listHint")} />
              </label>
            </div>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="allow_remote" defaultChecked={agent?.allow_remote} />{t("namedAgents.allowRemote")}
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="share_user" defaultChecked={agent?.share_user} />{t("namedAgents.shareUser")}
            </label>
          </>}
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="ghost" disabled={busy}>{t("common.cancel")}</Button></DialogClose>
            <Button type="submit" disabled={busy || offline || (!work && (invalid || !name))}>
              {t(work ? "namedAgents.start" : "namedAgents.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
