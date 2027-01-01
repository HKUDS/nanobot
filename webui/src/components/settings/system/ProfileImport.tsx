import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SettingsGroup, SettingsRow } from "@/components/settings/shared/SettingsControls";
import { DirectoryPicker } from "@/components/thread/WorkspaceControls";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PersistentToast, useToast, type ToastController } from "@/components/ui/toast";
import { ToggleButton } from "@/components/ui/toggle-button";
import { useWorkspaceBrowser } from "@/hooks/useWorkspaceBrowser";
import { FolderOpen, RefreshCw } from "@/icons";
import { useClient } from "@/providers/ClientProvider";

type Profile = {
  id: string;
  name: string;
  path: string;
  workspace: string;
  other: boolean;
  chats: number;
  existing: number;
  models: boolean;
};
const parts = ["chats", "models"] as const;
type Preview = {
  profiles: Profile[];
  path?: string;
  source?: Profile;
  selected: (typeof parts[number])[];
  busy?: "preview" | "apply";
  error?: boolean;
};

function location(profile: Profile) {
  return [profile.path, profile.workspace].filter(Boolean).join(", ");
}

export function ProfileImport({ onModelsImported }: { onModelsImported: () => void }) {
  const { client, getToken } = useClient();
  const { loadWorkspaceProjects, browseWorkspaceDirectories } = useWorkspaceBrowser(getToken);
  const { t } = useTranslation();
  const toast = useToast();
  const summaryId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const errorToast = useRef<ToastController | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const { profiles = [], path, source, selected = [], busy, error } = preview ?? {};

  function clearErrorToast() {
    errorToast.current?.dismiss();
    errorToast.current = null;
  }

  useEffect(() => clearErrorToast, []);

  function showPreview(profiles: Profile[], path?: string, source?: Profile) {
    clearErrorToast();
    setPreview({ profiles, path, source, selected: source?.chats ? ["chats"] : [] });
  }

  async function run(action: "preview" | "refresh" | "apply", folder?: string) {
    const previous = preview;
    clearErrorToast();
    try {
      if (action !== "apply") {
        setPreview(previous
          ? { ...previous, busy: "preview", error: false }
          : { profiles: [], path: folder, selected: [], busy: "preview" });
        const { profiles } = await client.requestMutation<{ profiles: Profile[] }>("profile_import.preview", { path: folder }, 30_000);
        const suggestion = action === "refresh"
          ? profiles.find(p => p.id === source?.id)
          : profiles.find(p => !p.other || (folder && profiles.length === 1));
        showPreview(profiles, folder, suggestion);
      } else if (preview && source && selected.length) {
        setPreview({ ...preview, busy: "apply", error: false });
        const result = await client.requestMutation<Pick<Profile, "chats" | "models">>(
          "profile_import.apply", { id: source.id, parts: selected }, 300_000,
        );
        if (result.models) onModelsImported();
        setPreview(undefined);
        toast?.({ tone: "success", message: selected.includes("chats")
          ? t("profileImport.done", { total: result.chats }) : t("profileImport.saved") });
      }
    } catch {
      setPreview(previous
        ? { ...previous, busy: undefined, error: true }
        : { profiles: [], path: folder, selected: [], error: true });
      errorToast.current = toast?.({ tone: "error", message: t("profileImport.failed"), dedupeKey: "profile-import" }) ?? null;
    }
  }

  function changeSource(id: string) {
    if (id === ":browse") setBrowsing(true);
    else if (id === ":auto") void run("preview");
    else showPreview(profiles, path, profiles.find(p => p.id === id));
  }

  const names = new Map<string, number>();
  for (const { name } of profiles) names.set(name, (names.get(name) ?? 0) + 1);
  const title = t("profileImport.title");
  const choose = t("profileImport.chooseSource");
  const label = t("profileImport.source");
  return (
    <SettingsGroup>
      <SettingsRow targetId="runtime:profile-import" title={<>
        {title}
        <span id={summaryId} className="mt-1 block text-caption text-muted-foreground">{t("profileImport.summary")}</span>
      </>}>
        <Dialog open={!!preview} onOpenChange={open => {
          if (busy) return;
          if (open) void run("preview");
          else {
            clearErrorToast();
            setPreview(undefined);
          }
        }}>
          <DialogTrigger asChild>
            <Button variant="secondary" size="sm" aria-describedby={summaryId}>{choose}</Button>
          </DialogTrigger>
          <DialogContent className="grid-cols-[minmax(0,1fr)]" showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{t("profileImport.hint")}</DialogDescription>
            </DialogHeader>
            <SettingsGroup>
              <SettingsRow title={label} description={source && location(source)}>
                <Select value={source?.id ?? ""} onValueChange={changeSource} disabled={!!busy}>
                  <SelectTrigger ref={trigger} aria-label={label} className="max-w-[min(13rem,45vw)] rounded-full">
                    <SelectValue placeholder={choose}>{source?.name}</SelectValue>
                  </SelectTrigger>
                  <SelectContent onCloseAutoFocus={event => { if (browsing) event.preventDefault(); }}>
                    <SelectItem value=":browse"><span className="flex items-center gap-2">
                      <FolderOpen className="size-4" />{t("profileImport.browse")}
                    </span></SelectItem>
                    {path && <SelectItem value=":auto">{t("profileImport.other")}</SelectItem>}
                    {profiles.map(p => <SelectItem key={p.id} value={p.id} textValue={p.name} className="h-auto py-2 [&>span:first-child]:w-full">
                      <span className="flex max-w-[min(18rem,60vw)] items-center gap-3">
                        <bdi className="truncate">{p.name}</bdi>
                        <span className="ms-auto text-caption text-muted-foreground">{p.chats || ""}</span>
                      </span>
                      {names.get(p.name) !== 1 && <bdi dir="ltr"
                        className="block max-w-[min(18rem,60vw)] text-caption text-muted-foreground [overflow-wrap:anywhere]">
                        {location(p)}
                      </bdi>}
                    </SelectItem>)}
                  </SelectContent>
                </Select>
                <Button variant="ghost" size="icon" aria-label={t("common.refresh")} disabled={!!busy}
                  onClick={() => void run("refresh", path)}>
                  {busy === "preview" ? <LoadingRing className="size-4" /> : <RefreshCw className="size-4" />}
                </Button>
                <DirectoryPicker open={browsing} onOpenChange={setBrowsing} onCloseAutoFocus={() => trigger.current?.focus()}
                  initialPath={path ?? source?.path ?? "~"} onChoose={folder => void run("preview", folder)}
                  onBrowseDirectories={browseWorkspaceDirectories} onLoadProjects={loadWorkspaceProjects} />
              </SettingsRow>
              {preview && source && parts.map(part => {
                if (!source[part]) return null;
                const name = t(`profileImport.${part}`, { total: source[part] });
                return <SettingsRow key={part} title={name}>
                  <ToggleButton label={name} checked={selected.includes(part)} disabled={!!busy}
                    onChange={checked => setPreview({
                      ...preview, selected: checked ? [...selected, part] : selected.filter(p => p !== part),
                    })} />
                </SettingsRow>;
              })}
            </SettingsGroup>
            {!toast && error && (
              <div className="[&_[role=alert]]:whitespace-normal">
                <PersistentToast tone="error" message={t("profileImport.failed")} />
              </div>
            )}
            {!busy && !error && !profiles.length && <p className="text-sm text-muted-foreground">{t("profileImport.empty")}</p>}
            {!!source?.existing && <p className="text-caption text-muted-foreground">{t("profileImport.skipped", { total: source.existing })}</p>}
            <DialogFooter>
              <DialogClose asChild><Button variant="ghost" disabled={!!busy}>{t("common.cancel")}</Button></DialogClose>
              <Button disabled={!!busy || !selected.length} onClick={() => void run("apply", path)}>
                {busy === "apply" && <LoadingRing className="me-2 size-4" />}
                {t("profileImport.action")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </SettingsRow>
    </SettingsGroup>
  );
}
