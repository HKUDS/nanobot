import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { SettingsGroup, SettingsRow } from "@/components/settings/shared/SettingsControls";
import { DirectoryPicker } from "@/components/thread/WorkspaceControls";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToast } from "@/components/ui/toast";
import { ToggleButton } from "@/components/ui/toggle-button";
import { HoverHint } from "@/components/ui/tooltip";
import { useWorkspaceBrowser } from "@/hooks/useWorkspaceBrowser";
import { ChevronLeft, ChevronRight, FolderOpen, Info, RefreshCw } from "@/icons";
import { useClient } from "@/providers/ClientProvider";

type Profile = {
  id: string;
  name: string;
  other: boolean;
  existing: number;
  path: string;
  workspace: string;
  latest: string;
  chats: number;
  models: boolean;
  memory: boolean;
  skills: number;
};
type Part = "chats" | "models" | "memory" | "skills";

function location({ path, workspace }: Profile) {
  return workspace ? `${path}\n${workspace}` : path;
}

export function ProfileImport({ onModelsImported }: { onModelsImported: () => void }) {
  const { client, getToken } = useClient();
  const { loadWorkspaceProjects, browseWorkspaceDirectories } = useWorkspaceBrowser(getToken);
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [{ profiles, directory }, setPreview] = useState<{ profiles: Profile[]; directory?: string }>({ profiles: [] });
  const [source, setSource] = useState<Profile>();
  const [parts, setParts] = useState<Part[]>([]);

  function select(profile?: Profile) {
    setSource(profile);
    setParts(profile?.chats ? ["chats"] : []);
  }

  function failed() {
    toast?.({ tone: "error", message: t("profileImport.failed"), dedupeKey: "profile-import" });
  }

  async function preview(path?: string, mode: "open" | "refresh" | "back" = "open") {
    setBusy("preview");
    try {
      const { profiles } = await client.requestMutation<{ profiles: Profile[] }>(
        "profile_import.preview", { path }, 30_000,
      );
      setPreview({ profiles, directory: path });
      const main = path ? profiles : profiles.filter(p => !p.other);
      const next = mode === "refresh" ? profiles.find(p => p.id === source?.id)
        : mode === "open" && main.length === 1 ? main[0] : undefined;
      select(next);
    } catch {
      setPreview({ profiles: [], directory: path });
      select();
      failed();
    } finally {
      setBusy(null);
    }
  }

  async function apply() {
    if (!source || !parts.length) return;
    setBusy("apply");
    try {
      const result = await client.requestMutation<{ chats: number; models: boolean }>(
        "profile_import.apply", { id: source.id, parts }, 300_000,
      );
      if (result.models) onModelsImported();
      setOpen(false);
      toast?.({ tone: "success", message: parts.includes("chats")
        ? t("profileImport.done", { total: result.chats }) : t("profileImport.saved") });
    } catch {
      failed();
      select();
      setPreview({ profiles: [], directory });
    } finally {
      setBusy(null);
    }
  }

  const title = t("profileImport.title");
  const summaryId = useId();
  const browse = t("profileImport.browse");
  const refresh = t("common.refresh");
  const main = profiles.filter(p => !p.other);
  const others = profiles.filter(p => p.other);
  const choose = t("profileImport.chooseSource");
  const sourceLabel = t("profileImport.source");

  function row(profile: Profile) {
    const info = profile.chats ? t("profileImport.chats", { total: profile.chats })
      : profile.models ? t("profileImport.models")
      : profile.skills ? t("profileImport.skills", { total: profile.skills }) : t("profileImport.memory");
    return (
      <Button key={profile.id} variant="ghost" disabled={!!busy} title={location(profile)}
        className="h-auto w-full gap-3 px-3 py-3 text-start disabled:opacity-100" onClick={() => select(profile)}>
        <FolderOpen className="size-5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <bdi className="block truncate text-sm">{profile.name}</bdi>
          <span className="mt-0.5 flex flex-wrap gap-x-3 whitespace-normal text-caption font-normal text-muted-foreground">
            <span>{info}</span>
            {profile.latest && <time dateTime={profile.latest}>
              {new Date(profile.latest).toLocaleDateString(i18n.language, { dateStyle: "medium" })}
            </time>}
          </span>
        </span>
        <ChevronRight className="size-4 text-muted-foreground rtl:rotate-180" />
      </Button>
    );
  }
  return (
    <SettingsGroup>
      <SettingsRow title={<>
        {title}
        <span id={summaryId} className="mt-1 block text-caption text-muted-foreground">{t("profileImport.summary")}</span>
      </>}>
        <Dialog open={open} onOpenChange={next => {
          if (busy) return;
          setOpen(next);
          if (next) {
            setPreview({ profiles: [] });
            select();
            void preview();
          }
        }}>
          <DialogTrigger asChild>
            <Button variant="secondary" size="sm" aria-describedby={summaryId}>{choose}</Button>
          </DialogTrigger>
          <DialogContent className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto" showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{t("profileImport.hint")}</DialogDescription>
            </DialogHeader>
            <div className="flex min-w-0 items-center gap-1" aria-busy={busy === "preview"}>
              {source || directory ? (
                <Button variant="ghost" size="sm" aria-label={choose} disabled={!!busy}
                  className="min-w-0 gap-1 px-1" onClick={() => directory ? void preview(undefined, "back") : select()}>
                  <ChevronLeft className="size-4 shrink-0 rtl:rotate-180" />
                  <bdi className="truncate">{source?.name ?? choose}</bdi>
                </Button>
              ) : <h3 className="text-sm font-medium">{sourceLabel}</h3>}
              {source && <Popover>
                <PopoverTrigger asChild>
                  <Button variant="ghost" size="icon" className="size-7 shrink-0 text-muted-foreground" aria-label={sourceLabel}>
                    <Info className="size-4" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent aria-label={sourceLabel} className="max-w-[min(22rem,calc(100vw-3rem))] overflow-y-auto px-3 py-2">
                  <bdi dir="ltr" className="block select-text whitespace-pre-line text-caption [overflow-wrap:anywhere]">
                    {location(source)}
                  </bdi>
                </PopoverContent>
              </Popover>}
              <div className="ms-auto" />
              <HoverHint content={refresh}>
                <Button variant="ghost" size="icon" aria-label={refresh} disabled={!!busy} onClick={() => void preview(directory, "refresh")}>
                  {busy === "preview" ? <LoadingRing className="size-4" /> : <RefreshCw className="size-4" />}
                </Button>
              </HoverHint>
            </div>
            {source ? <>
              {source.existing > 0 && <p className="text-caption text-muted-foreground">
                {t("profileImport.skipped", { total: source.existing })}
              </p>}
              <SettingsGroup>
                {(["chats", "models", "memory", "skills"] as const).map(part => {
                  if (!source[part]) return null;
                  const label = t(`profileImport.${part}`, { total: source[part] });
                  return <SettingsRow key={part} title={label}>
                    <ToggleButton label={label} checked={parts.includes(part)} disabled={!!busy}
                      onChange={checked => setParts(prev => checked ? [...prev, part] : prev.filter(p => p !== part))} />
                  </SettingsRow>;
                })}
              </SettingsGroup>
            </> : (
              <div className="-mt-3 max-h-[45dvh] overflow-y-auto overscroll-contain">
                {main.length > 0 && <SettingsGroup>{main.map(row)}</SettingsGroup>}
                {others.length > 0 && <Disclosure className="mt-1" summaryClassName="flex items-center gap-1.5 px-2 py-2 text-caption text-muted-foreground"
                  summary={<>
                    <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/disclosure:rotate-90 motion-reduce:transition-none" />
                    {t("profileImport.other")} <span className="tabular-nums">{others.length}</span>
                  </>}>
                  {others.map(row)}
                </Disclosure>}
                {!busy && !profiles.length && <p className="py-2 text-sm text-muted-foreground">{t("profileImport.empty")}</p>}
              </div>
            )}
            <DialogFooter className={source ? undefined : "flex-row flex-wrap items-center justify-between sm:justify-between"}>
              {!source && <DirectoryPicker initialPath={directory ?? main[0]?.path ?? "~"} hint={browse} disabled={!!busy}
                onBrowseDirectories={browseWorkspaceDirectories} onLoadProjects={loadWorkspaceProjects}
                onChoose={path => void preview(path)}>
                <Button variant="ghost" className="me-auto gap-2" disabled={!!busy}>
                  <FolderOpen className="size-4" />{browse}
                </Button>
              </DirectoryPicker>}
              <DialogClose asChild>
                <Button variant="ghost" disabled={!!busy}>{t("common.cancel")}</Button>
              </DialogClose>
              {source && <Button disabled={!!busy || !parts.length} onClick={() => void apply()}>
                {busy === "apply" && <LoadingRing className="me-2 size-4" />}
                {t("profileImport.action")}
              </Button>}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </SettingsRow>
    </SettingsGroup>
  );
}
