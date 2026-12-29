import { useEffect, useId, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnimatePresence, m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  FolderOpen,
  Laptop,
  MoreHorizontal,
  Plus,
  Server,
} from "@/icons";
import { useTranslation } from "react-i18next";
import { SettingsGroup } from "@/components/settings/shared/SettingsControls";
import { CodeBlock } from "@/components/CodeBlock";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DisclosureContent } from "@/components/ui/disclosure";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import {
  AnimatedPresencePanel,
  BlurMorph,
  SlideSwap,
  useMotionAllowed,
} from "@/components/ui/motion-primitives";
import { PersistentToast, ToastViewport, useToast } from "@/components/ui/toast";
import { useClient } from "@/providers/ClientProvider";
import { groupRemoteProfiles, isCompatibilityError, remoteAction, type RemoteInspection, type RemoteProfile } from "@/lib/remote-instances";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import { hasOpenDialogSurface } from "@/lib/dom-overlays";
import { parseSSHAddress } from "@/lib/ssh-address";
import { clearPairReturn, readPairReturn, subscribePairReturn } from "@/lib/remote-pair-return";
import { useRemoteConnections } from "./remote-context";
import { SSHHostPicker } from "./SSHHostPicker";
import { QuickPairSetup } from "./QuickPairSetup";
import { PairRouteSettings } from "./PairRouteSettings";
import { CheckMotion, RemoteAlert } from "./RemoteFeedback";
import { HostConnectionStatus } from "./HostConnectionStatus";
import { HostCompatibilityDialog } from "./HostCompatibilityDialog";
import { RemoteDirectoryPlaceholder } from "@/components/settings/shared/RemoteDirectoryPlaceholder";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import "./remote-layout.css";

// Only editable fields may go back through remote.save, never connection metadata.
function profileFields(profile?: RemoteProfile) {
  if (!profile) return {
    name: "", host: "", port: null, ssh_config: "", identity_file: "",
    config_path: "~/.nanobot/config.json", runtime_user: "",
  };
  const { name, host, port, ssh_config, identity_file, config_path, runtime_user } = profile;
  return { name, host, port, ssh_config, identity_file, config_path, runtime_user };
}

export interface RemotePageProps {
  hostChromeInset?: boolean;
  showBackButton?: boolean;
  onBackToChat?: () => void;
}

const closedEditor = {
  editorOpen: false, editing: false, savedId: "", sshOptions: false, manualLocation: false,
  errorCode: "", commandImported: false, inspection: null, fingerprint: null,
};
type Editor = Omit<typeof closedEditor, "inspection" | "fingerprint"> & {
  fingerprint: { id: string; fingerprint: string; challenge: string; inspect: boolean } | null;
  inspection: RemoteInspection | null;
};

export function RemoteConnectionsPage({ hostChromeInset = false, showBackButton = false, onBackToChat }: RemotePageProps) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  const { client } = useClient();
  const connections = useRemoteConnections();
  const showToast = useToast();
  const [form, setForm] = useState(() => profileFields());
  const [editor, edit] = useReducer((state: Editor, patch: Partial<Editor>) => ({ ...state, ...patch }), closedEditor);
  const { editorOpen, editing, savedId, sshOptions, manualLocation, inspection, commandImported, errorCode, fingerprint } = editor;
  const returnedPair = useSyncExternalStore(subscribePairReturn, readPairReturn);
  const [quickOpen, setQuickOpen] = useState(!!returnedPair);
  const [quickReturn, setQuickReturn] = useState(returnedPair);
  const [pairRoute, setPairRoute] = useState("");
  const [details, setDetails] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [routeOpen, setRouteOpen] = useState(false);
  const [versionId, setVersionId] = useState("");
  const [renaming, setRenaming] = useState<RemoteProfile | null>(null);
  const [name, setName] = useState("");
  const [renameError, setRenameError] = useState("");
  const [busy, setBusy] = useState("");
  const describeError = (code: string) => t(`remote.errors.${code}`, { defaultValue: t("remote.errors.unknown") });
  const error = errorCode && describeError(errorCode);
  const [confirmation, setConfirmation] = useState<{
    action: "remove" | "disconnect";
    profile: RemoteProfile;
    open: boolean;
  } | null>(null);
  const hostInput = useRef<HTMLInputElement>(null);
  const editorTrigger = useRef<HTMLButtonElement | null>(null);
  const mounted = useRef(true);
  const operation = useRef(0);
  const optionsId = useId();
  const statusId = useId();
  const nameId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const refresh = connections?.refresh;
  const watchDirectory = connections?.watchDirectory;
  const visible = connections?.localActive || connections?.managing;
  useEffect(() => { if (visible) return watchDirectory?.(); }, [visible, watchDirectory]);
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => { if (connections?.managing) page.current?.focus({ preventScroll: true }); }, [connections?.managing]);

  useEffect(() => { if (returnedPair) { setQuickReturn(returnedPair); setQuickOpen(true); } }, [returnedPair]);

  useEffect(() => {
    mounted.current = true;
    void refresh?.().catch(() => {});
    return () => { mounted.current = false; operation.current += 1; };
  }, [refresh]);

  const nanobotError = /^(config_|runtime_user_|webui_|remote_auth_|remote_unreachable|incompatible_gateway|python_|probe_failed)/.test(errorCode);
  const locationStep = !!inspection || manualLocation || nanobotError || errorCode === "location_required";
  const wizardStepKey = fingerprint ? "verify" : (locationStep && !editing) ? "location" : "server";
  const editorMode = fingerprint ? "verify" : editing ? "edit" : "add";
  const heading = (key: string) => <BlurMorph contentKey={editorMode} className="justify-start">{t(key)}</BlurMorph>;
  const wizardRank = wizardStepKey === "verify" ? 2 : wizardStepKey === "location" ? 1 : 0;
  const prevWizardRank = useRef(wizardRank);
  const wizardDirection = wizardRank >= prevWizardRank.current ? 1 : -1;
  useEffect(() => {
    prevWizardRank.current = wizardRank;
  }, [wizardRank]);

  if (!connections) return null;
  const { directory, directoryError, connect: connectHost } = connections;
  const findProfile = (id: string) => directory?.profiles.find((item) => item.id === id);
  const isOpen = (profile: RemoteProfile) => profile.connected || connections.openHostIds.includes(profile.id);
  const showError = (reason: unknown) => {
    const code = reason instanceof Error ? reason.message : "unknown";
    edit(/^(ssh_|host_key_|local_file_not_found)/.test(code)
      ? { errorCode: code, inspection: null, manualLocation: false } : { errorCode: code });
  };
  const closeEditor = () => {
    operation.current += 1;
    if (busy) connections.cancel();
    setBusy("");
    edit({ editorOpen: false, fingerprint: null, errorCode: "" });
  };
  const beginEditor = (profile?: RemoteProfile, retry = false) => {
    if (!retry) operation.current += 1;
    edit({ ...(retry ? { sshOptions: false, manualLocation: false, inspection: null } : closedEditor),
      editorOpen: true, editing: !!profile && !retry, savedId: profile?.id || "" });
    setForm(profileFields(profile));
  };

  // Saving, verifying and opening are stages of the same cancellable operation.
  const run = async (stage: string, work: (wanted: () => boolean) => Promise<void>) => {
    const attempt = ++operation.current;
    const wanted = () => mounted.current && attempt === operation.current;
    setBusy(stage);
    edit({ errorCode: "" });
    try { await work(wanted); }
    catch (reason) { if (wanted()) showError(reason); }
    finally { if (wanted()) setBusy(""); }
  };

  const importCommand = () => {
    if (!/^ssh\s/.test(form.host.trim())) return;
    try {
      setForm(parseForm());
      edit({ commandImported: true, errorCode: "" });
    } catch (reason) { showError(reason); }
  };

  const field = (key: Exclude<keyof typeof form, "port" | "host">, placeholder?: string) => {
    const label = t(`remote.${key}`);
    const choose = t("remote.setup.chooseFile", { field: label });
    const pick = () => run(`pick-${key}`, async (wanted) => {
      const { path } = await remoteAction<{ path: string | null }>(client, "pick_file", {});
      if (wanted() && typeof path === "string" && path) setForm(previous => ({ ...previous, [key]: path }));
    });
    return <RemoteField label={label} value={form[key]} placeholder={placeholder} disabled={!!busy}
      onChange={value => setForm({ ...form, [key]: value })} action={(key === "ssh_config" || key === "identity_file") &&
        <Button type="button" variant="ghost" size="icon" className="shrink-0" disabled={!!busy} title={choose} aria-label={choose} onClick={pick}>
          {busy === `pick-${key}` ? <LoadingRing className="h-4 w-4" /> : <FolderOpen className="h-4 w-4" />}
        </Button>} />;
  };
  const locationFields = (editing || manualLocation || nanobotError || (errorCode === "location_required" && !inspection)) &&
    <div className="space-y-3">
      {field("config_path")}{field("runtime_user")}
      <p className="text-xs leading-5 text-muted-foreground">{t("remote.setup.locationHint")}</p>
    </div>;

  const parseForm = () => ({ ...form, ...parseSSHAddress(form.host) });
  const saveProfile = (parsed = parseForm()) => ({ ...parsed, name: form.name.trim() || parsed.host });
  const connect = (id: string) => run(id, (wanted) => openHost(id, wanted, false));
  const openHost = async (id: string, wanted: () => boolean, inspect: boolean) => {
    setBusy(inspect ? "inspect" : id); edit({ errorCode: "" });
    try {
      if (inspect) {
        const result = await remoteAction<RemoteInspection>(client, "inspect", { id });
        if (!wanted()) return;
        if (!result || !Array.isArray(result.candidates) || typeof result.hostname !== "string") throw new Error("probe_failed");
        const single = result.candidates.length === 1 ? result.candidates[0] : null;
        const location = single ? { config_path: single.config_path, runtime_user: single.runtime_user } : { config_path: "", runtime_user: "" };
        // Even a sole service account needs explicit selection before we try sudo.
        const needsChoice = !single || !!single.runtime_user;
        edit(needsChoice ? { inspection: result, manualLocation: !result.candidates.length } : { inspection: result });
        if (result.candidates.length) setForm(previous => ({ ...previous, ...location }));
        if (needsChoice) return;
        const profile = { ...saveProfile(), ...location };
        if (profile.config_path !== form.config_path || profile.runtime_user !== form.runtime_user) {
          await remoteAction(client, "save", { id, profile });
        }
        if (!wanted()) return;
        await refresh?.();
        if (!wanted()) return;
        setBusy(id);
      }
      await connectHost(id, wanted);
      if (wanted()) edit({ editorOpen: false, fingerprint: null });
    } catch (reason) {
      if (!wanted()) return;
      const code = reason instanceof Error ? reason.message : "unknown";
      if (code === "host_key_unknown") {
        const result = await remoteAction<{ fingerprint: string; challenge: string }>(client, "fingerprint", { id });
        if (wanted()) edit({ fingerprint: { id, ...result, inspect } });
      } else if (isCompatibilityError(code)) {
        await refresh?.().catch(() => {});
        if (wanted()) { edit({ editorOpen: false }); setVersionId(id); showError(reason); }
      } else if (code === "same_instance" && showToast && !editorOpen && !fingerprint && !detailsOpen
        && page.current && !page.current.closest("[hidden], [inert], [aria-hidden='true']") && !hasOpenDialogSurface()) {
        showToast({ message: t("remote.errors.same_instance"), tone: "error", dedupeKey: "remote-same-instance" });
      } else {
        const profile = findProfile(id);
        if (code !== "local_webui_unavailable" && !editorOpen && profile && !profile.paired) beginEditor(profile, true);
        showError(reason);
      }
    }
  };

  const trustHost = () => fingerprint && run("trust", async (wanted) => {
    const { id, challenge, inspect } = fingerprint;
    await remoteAction(client, "trust", { id, challenge });
    if (!wanted()) return;
    edit({ fingerprint: null });
    await openHost(id, wanted, inspect);
  });

  const save = () => {
    if (busy) return;
    if (locationStep && !form.config_path.trim()) return edit({ errorCode: "location_required" });
    return run("save", async (wanted) => {
      // Enter can submit the form without firing the address field's blur handler.
      const parsed = parseForm();
      setForm(parsed);
      const { id } = await remoteAction<{ id: string }>(client, "save", { id: savedId, profile: saveProfile(parsed) });
      if (wanted()) edit({ savedId: id });
      await refresh?.();
      if (!wanted()) return;
      if (editing) edit({ editorOpen: false });
      else await openHost(id, wanted, !inspection && !manualLocation);
    });
  };
  const rename = async () => {
    if (!renaming || busy) return;
    if (!name.trim()) { setRenameError(t("common.nameRequired", "Enter a name.")); nameInput.current?.focus(); return; }
    if (name.trim() === renaming.name) { setRenaming(null); return; }
    setBusy("rename"); setRenameError(""); setRenaming(null);
    try {
      await connections.rename(renaming.id, name.trim());
    } catch (reason) {
      if (mounted.current) {
        setRenaming(renaming);
        setRenameError(describeError(reason instanceof Error ? reason.message : "unknown"));
      }
    } finally { if (mounted.current) setBusy(""); }
  };
  const pageError = error || (directoryError ? t("remote.errors.directory_unavailable") : "");
  const showPageStatus = !editorOpen && !fingerprint && !confirmation?.open && !connections.viewLimitOpen;
  const openingProfile = showPageStatus && findProfile(busy);
  const picking = busy.startsWith("pick-");
  const editorBusy = !!busy && !picking;
  const editorAction = editing ? "remote.save" : locationStep ? "remote.setup.openNanobot" : "remote.connect";
  const editorLabel = !editorBusy ? editorAction : busy === "save" ? "remote.saving"
    : busy === "inspect" ? "remote.setup.checking" : "remote.setup.opening";
  const editingProfile = editing ? findProfile(savedId) : null;
  const editSSH = () => edit({ inspection: null, manualLocation: false, errorCode: "", sshOptions: true });
  const groups = groupRemoteProfiles(directory?.profiles || [], connections.activeHostId);
  const detailGroup = groups.find((group) => group.id === details);
  const detailConnection = detailGroup?.connections.find(isOpen);
  const removing = confirmation?.action === "remove";
  const target = confirmation?.profile;
  const removalIsShared = removing && groups.some((group) => group.connections.length > 1 && group.connections.some((profile) => profile.id === target?.id));
  const closeConfirmation = () => setConfirmation(confirmation && { ...confirmation, open: false });
  const confirm = () => {
    if (!confirmation?.open) return;
    const { action, profile } = confirmation;
    void run(removing ? "remove" : profile.id, async (wanted) => {
      await connections[action](profile.id);
      if (wanted()) closeConfirmation();
    });
  };
  const ask = (action: "disconnect" | "remove", profile: RemoteProfile) => {
    setDetailsOpen(false);
    edit({ errorCode: "" });
    setConfirmation({ action, profile, open: true });
  };
  const connectionActions = (profile: RemoteProfile, grouped = false) => <>
    <DropdownMenuItem disabled={isOpen(profile)} onSelect={() => {
      setDetailsOpen(false);
      if (profile.paired) { setPairRoute(profile.id); setRouteOpen(true); }
      else beginEditor(profile);
    }}>{t(profile.paired ? "remote.pair.route" : "remote.edit")}</DropdownMenuItem>
    {isOpen(profile) && <DropdownMenuItem onSelect={() => ask("disconnect", profile)}>{t("remote.disconnect")}</DropdownMenuItem>}
    <DropdownMenuItem tone="destructive" onSelect={() => ask("remove", profile)}>{t(grouped ? "remote.sameInstance.forgetConnection" : "remote.forget")}</DropdownMenuItem>
  </>;

  return <div ref={page} tabIndex={-1} role="region" aria-label={t("remote.title")} className="flex min-h-0 flex-1 flex-col overflow-hidden bg-settings-canvas outline-none">
    <ToastViewport surface="catalog">
      {openingProfile ? (
        <PersistentToast
          tone="info"
          icon={<LoadingRing className="h-3.5 w-3.5 text-muted-foreground" />}
          message={t("remote.preparing", { name: openingProfile.name })}
          action={{ label: t("remote.cancelSwitch"), run: closeEditor }}
        />
      ) : null}
      {pageError && showPageStatus ? (
        <PersistentToast
          tone="error"
          message={pageError}
          action={directoryError ? {
            label: t("remote.retry"),
            disabled: Boolean(busy),
            run: () => { void run("refresh", async () => { await refresh?.(); }); },
          } : undefined}
          secondaryAction={!directoryError ? {
            label: t("common.dismiss"),
            run: () => edit({ errorCode: "" }),
          } : undefined}
        />
      ) : null}
    </ToastViewport>
    <div data-settings-scrollport="" className="min-w-0 flex-1 overflow-y-auto">
      <Scrollbar />
      <div data-settings-section="remote"
        className={cn("settings-grid settings-feature-page mx-auto w-full animate-in fade-in-0 slide-in-from-bottom-1 py-6 duration-200 ease-out motion-reduce:animate-none sm:py-8 lg:py-12",
          hostChromeInset && "pt-[4.25rem] sm:pt-[4.25rem] lg:pt-[4.75rem]")}>
        {showBackButton && onBackToChat ? (
          <div className="mb-3 flex items-center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onBackToChat}
              className="h-9 gap-1.5 rounded-full ps-2.5 pe-3.5 text-ui font-medium text-muted-foreground hover:text-foreground"
            >
              <ChevronLeft aria-hidden="true" className="h-4 w-4 rtl:rotate-180" />
              <span>{t("remote.back")}</span>
            </Button>
          </div>
        ) : null}
        <h1 className="sr-only">{t("remote.title")}</h1>
        <div className="settings-stack">
          {directory?.available && <>
            <SettingsGroup>
              <button type="button" className="settings-list-row settings-hover flex w-full items-start gap-3 py-3 text-left"
                aria-current={connections.localActive || undefined} onClick={connections.selectLocal}>
                <Laptop className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1"><span className="block text-control-label leading-[21px]">{t("remote.local")}</span>
                  {directory.machine_name && <span className="mt-0.5 block truncate text-xs text-muted-foreground">{directory.machine_name}</span>}</span>
                {connections.localActive && <span className="flex self-center items-center gap-1.5 text-xs text-muted-foreground"><Check className="h-3.5 w-3.5" />{t("remote.current")}</span>}
              </button>
            </SettingsGroup>
            {directory.profiles.length > 0 && <SettingsGroup>
              <ProfileRows animated={allowed}>
                {groups.map(({ id: groupId, profile, connections: entries }) => {
                  const current = connections.activeHostId === profile.id;
                  const contents = (
                    <>
                      <button type="button" aria-label={`${profile.name} ${profile.host}`} aria-describedby={`${statusId}-${profile.id}`}
                        aria-current={current || undefined}
                        className="group flex min-h-[60px] min-w-0 flex-1 items-start gap-3 rounded-xl py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" disabled={!!busy} onClick={(event) => {
                        editorTrigger.current = event.currentTarget; void connect(profile.id);
                      }}>
                        {busy === profile.id ? <LoadingRing className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" /> : <Server className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />}
                        <span className="min-w-0 flex-1"><span className="block truncate text-control-label leading-[21px]">{profile.name}</span><span className="mt-0.5 block truncate text-xs text-muted-foreground">{profile.host}</span>
                          {groups.some((other) => other.id !== groupId && other.profile.name === profile.name && other.profile.host === profile.host) && <span className="mt-0.5 block truncate text-xs text-muted-foreground" title={profile.config_path}>{profile.port ? <span className="mr-2">:{profile.port}</span> : null}{profile.config_path}</span>}
                          <span id={`${statusId}-${profile.id}`} className="mt-1 block"><HostConnectionStatus state={connections.hostStates[profile.id] || "closed"} /></span>
                          {profile.compatibility && profile.compatibility.status !== "compatible" && <span className="mt-1 block text-xs text-muted-foreground">
                            {t(`remote.compatibility.${profile.compatibility.status}`)}
                          </span>}
                          {profile.paired && typeof profile.authorized_until === "number" && Number.isFinite(profile.authorized_until)
                            && profile.authorized_until * 1000 <= Date.now() + 7 * 86_400_000 && <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                              {t(profile.authorized_until * 1000 <= Date.now() ? "remote.pair.expiredDevice" : "remote.pair.expiringDevice", {
                                date: new Date(profile.authorized_until * 1000).toLocaleDateString(),
                              })}
                            </span>}
                        </span>
                        {current ? <CheckMotion scale={0.6} className="self-center"><Check aria-label={t("remote.current")} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /></CheckMotion>
                          : <ArrowUpRight aria-hidden className="h-3.5 w-3.5 shrink-0 self-center text-muted-foreground transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 motion-reduce:transition-none motion-reduce:group-hover:translate-x-0 motion-reduce:group-hover:translate-y-0" />}
                      </button>
                      <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" disabled={!!busy}
                        onPointerDown={(event) => { editorTrigger.current = event.currentTarget; }}
                        onKeyDown={(event) => { editorTrigger.current = event.currentTarget; }}
                        aria-label={t("remote.manage", { name: profile.name })}><MoreHorizontal className="h-4 w-4" /></Button></DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => { setRenaming(profile); setName(profile.name); setRenameError(""); }}>{t("remote.rename.action")}</DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => setVersionId(profile.id)}>{t("remote.compatibility.title")}</DropdownMenuItem>
                          {entries.length > 1 ? <DropdownMenuItem onSelect={() => { setDetails(groupId); setDetailsOpen(true); }}>{t("remote.sameInstance.details")}</DropdownMenuItem> : connectionActions(profile)}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </>
                  );
                  const row = "settings-list-row settings-hover flex items-center gap-2 transition-colors";
                  return allowed ? (
                    <m.div key={groupId} className={cn(row, "overflow-hidden")} layout="position"
                      initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }}
                      exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2, ease: MOTION_EASE }}>
                      {contents}
                    </m.div>
                  ) : <div key={groupId} className={row}>{contents}</div>;
                })}
              </ProfileRows>
            </SettingsGroup>}
            <div className="settings-list-inset"><Button variant="ghost" className="remote-action gap-2" disabled={!!busy} onClick={(event) => {
              editorTrigger.current = event.currentTarget; setQuickReturn(null); setQuickOpen(true);
            }}><Plus className="h-4 w-4" />{t("remote.add")}</Button></div>
          </>}
          {!directory && !directoryError && <SkeletonStatus label={t("remote.loading")} className=""><RemoteDirectoryPlaceholder /></SkeletonStatus>}
          {directory && !directory.available && <p className="settings-list-inset text-sm text-muted-foreground">{t("remote.unavailable")}</p>}
        </div>
      </div>
    </div>

    <HostCompatibilityDialog profile={findProfile(versionId)}
      clientVersion={directory?.client_version} onClose={() => setVersionId("")} />
    <Dialog open={!!renaming} onOpenChange={(open) => { if (!open && !busy) setRenaming(null); }}>
      <DialogContent className="remote-dialog max-h-[85dvh] max-w-sm overflow-y-auto" onOpenAutoFocus={(event) => {
        event.preventDefault(); nameInput.current?.focus(); nameInput.current?.select();
      }} onCloseAutoFocus={(event) => { event.preventDefault(); editorTrigger.current?.focus({ preventScroll: true }); }}>
        <DialogHeader>
          <DialogTitle>{t("remote.rename.title")}</DialogTitle>
          <DialogDescription>{t("remote.rename.hint")}</DialogDescription>
        </DialogHeader>
        <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void rename(); }}>
          <div className="space-y-1.5">
            <label htmlFor={nameId} className="block text-xs font-medium text-foreground">{t("remote.rename.name")}</label>
            <Input ref={nameInput} id={nameId} value={name} maxLength={64} required disabled={!!busy}
              aria-label={t("remote.rename.name")}
              aria-invalid={!!renameError} aria-describedby={renameError ? `${nameId}-error` : undefined}
              onChange={(event) => { setName(event.target.value); setRenameError(""); }} />
            {renameError && <p id={`${nameId}-error`} role="alert" className="text-xs leading-5 text-destructive">{renameError}</p>}
          </div>
          <div className="remote-dialog-actions">
            <Button type="button" variant="ghost" disabled={!!busy} onClick={() => setRenaming(null)}>{t("common.cancel")}</Button>
            <Button type="submit" disabled={!!busy} aria-busy={!!busy}>
              {busy && <LoadingRing className="mr-2 h-4 w-4" />}{t(busy ? "remote.saving" : "remote.save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog open={detailsOpen && !!detailGroup} onOpenChange={(open) => { if (!open) setDetailsOpen(false); }}>
      <DialogContent className="remote-dialog flex max-h-[85dvh] max-w-md flex-col overflow-hidden">
        <DialogHeader><DialogTitle>{t("remote.sameInstance.details")}</DialogTitle><DialogDescription>{t("remote.sameInstance.detailsHint")}</DialogDescription></DialogHeader>
        <div className="min-h-0 space-y-2 overflow-y-auto">
          {detailGroup?.connections.map((profile, index) => <div key={profile.id} className="flex items-center gap-2 rounded-2xl bg-muted/40 p-3">
            <button type="button" disabled={!!busy || (!!detailConnection && detailConnection.id !== profile.id)} aria-current={connections.activeHostId === profile.id || undefined}
              className="min-w-0 flex-1 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => { setDetailsOpen(false); void connect(profile.id); }}>
              <span className="flex items-center gap-2 text-ui font-medium">{t("remote.sameInstance.connection", { count: index + 1 })}{connections.activeHostId === profile.id && <Check aria-label={t("remote.current")} className="h-3.5 w-3.5" />}</span>
              <span className="mt-1 block truncate text-xs text-muted-foreground">{profile.host}</span>
              <HostConnectionStatus state={connections.hostStates[profile.id] || "closed"} />
              {profile.authorized_until != null && <span className="mt-1 block text-xs text-muted-foreground">{t(profile.authorized_until * 1000 <= Date.now() ? "remote.pair.expiredDevice" : "remote.pair.expiringDevice", { date: new Date(profile.authorized_until * 1000).toLocaleString() })}</span>}
            </button>
            <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" className="h-8 w-8 shrink-0" disabled={!!busy} aria-label={t("remote.sameInstance.manageConnection", { count: index + 1 })}><MoreHorizontal className="h-4 w-4" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">{connectionActions(profile, true)}</DropdownMenuContent>
            </DropdownMenu>
          </div>)}
        </div>
        {detailConnection && <p className="text-xs leading-5 text-muted-foreground">{t("remote.sameInstance.switchHint")}</p>}
      </DialogContent>
    </Dialog>

    <Dialog open={quickOpen} onOpenChange={(open) => { setQuickOpen(open); if (!open) clearPairReturn(); }}>
      <DialogContent className="remote-dialog flex max-h-[85dvh] max-w-md flex-col overflow-hidden">
        <QuickPairSetup key={quickReturn?.code || "new"} returned={quickReturn} active={quickOpen} onSSH={() => { clearPairReturn(); setQuickOpen(false); beginEditor(); }} onClose={() => { clearPairReturn(); setQuickOpen(false); }} />
      </DialogContent>
    </Dialog>
    <Dialog open={routeOpen} onOpenChange={setRouteOpen}>
      <DialogContent className="remote-dialog max-w-md overflow-y-auto"><DialogHeader><DialogTitle>{t("remote.pair.route")}</DialogTitle><DialogDescription>{t("remote.pair.routeHint")}</DialogDescription></DialogHeader>
        {pairRoute && <PairRouteSettings key={pairRoute} id={pairRoute} showHint={false} onSaved={() => setRouteOpen(false)} />}
      </DialogContent>
    </Dialog>
    <Dialog open={editorOpen || !!fingerprint} onOpenChange={(open) => { if (!open) closeEditor(); }}>
      <DialogContent className="remote-dialog flex max-h-[85dvh] max-w-md flex-col overflow-hidden" onOpenAutoFocus={(event) => {
        if (!fingerprint) { event.preventDefault(); hostInput.current?.focus(); }
      }} onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (!editorTrigger.current?.closest("[inert]")) editorTrigger.current?.focus({ preventScroll: true });
      }}>
        <DialogHeader className="shrink-0">
          <DialogTitle>{heading(editorMode === "edit" ? "remote.edit" : `remote.${editorMode}Title`)}</DialogTitle>
          <DialogDescription>{heading(`remote.${editorMode}Description`)}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); if (!fingerprint) void save(); }} className="flex min-h-0 flex-col gap-4">
          <div className="-mx-1 min-h-0 space-y-4 overflow-y-auto overscroll-contain px-1">
            {!editing && !fingerprint && <ol aria-label={t("remote.setup.progress")} className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <li aria-current={!locationStep ? "step" : undefined} className={cn("flex items-center gap-1.5 transition-colors duration-200", !locationStep && "text-foreground")}>
                <span className="inline-flex h-4 w-4 items-center justify-center">
                  <BlurMorph contentKey={locationStep ? "done" : "step1"} variant="icon">
                    {locationStep ? <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> : <span>1</span>}
                  </BlurMorph>
                </span>
                {t("remote.setup.server")}
              </li>
              <li aria-hidden="true" className="relative h-px w-6 overflow-hidden rounded-full bg-border">
                {allowed ? (
                  <m.span
                    className="absolute inset-0 origin-left bg-foreground/75"
                    initial={false}
                    animate={{ scaleX: locationStep ? 1 : 0 }}
                    transition={MOTION_SPRINGS.gentle}
                  />
                ) : (
                  <span
                    className={cn(
                      "absolute inset-0 bg-foreground/75 transition-opacity",
                      locationStep ? "opacity-100" : "opacity-0",
                    )}
                  />
                )}
              </li>
              <li aria-current={locationStep ? "step" : undefined} className={cn("flex items-center gap-1.5 transition-colors duration-200", locationStep && "text-foreground")}><span>2</span>{t("remote.setup.nanobot")}</li>
            </ol>}
            <SlideSwap contentKey={wizardStepKey} direction={wizardDirection} className="space-y-4">
              {fingerprint ? (
                <>
                  <div className="space-y-2 rounded-2xl bg-muted/40 p-3">
                    <p className="break-all text-ui font-medium">{findProfile(fingerprint.id)?.host || form.host}</p>
                    <code className="block select-text break-all text-xs text-muted-foreground">{fingerprint.fingerprint}</code>
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">{t("remote.verifyHint")}</p>
                </>
              ) : locationStep && !editing ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-3 rounded-2xl bg-muted/40 px-3 py-2.5">
                    <span className="min-w-0 text-ui"><span className="block font-medium">{t("remote.setup.signedIn")}</span><span className="block truncate text-xs text-muted-foreground">{form.host}</span></span>
                    <Button type="button" size="sm" variant="ghost" className="remote-action" disabled={!!busy} onClick={editSSH}>{t("remote.setup.changeServer")}</Button>
                  </div>
                  {!!inspection?.candidates.length && <fieldset className="space-y-2">
                    <legend className="mb-2 text-ui font-medium">{t("remote.setup.chooseNanobot")}</legend>
                    {inspection.candidates.map((candidate) => <label key={candidate.config_path + candidate.runtime_user} className={cn("flex cursor-pointer items-start gap-3 rounded-2xl border p-3 transition-colors", !manualLocation && form.config_path === candidate.config_path && form.runtime_user === candidate.runtime_user ? "border-foreground/30 bg-muted/40" : "border-border hover:bg-muted/30")}>
                      <input type="radio" name="nanobot-location" className="mt-1 accent-foreground" disabled={!!busy}
                        checked={!manualLocation && form.config_path === candidate.config_path && form.runtime_user === candidate.runtime_user}
                        onChange={() => { edit({ manualLocation: false, errorCode: "" }); setForm({ ...form, config_path: candidate.config_path, runtime_user: candidate.runtime_user }); }} />
                      <span className="min-w-0 text-ui"><span className="block font-medium [overflow-wrap:anywhere]">{candidate.service || t("remote.setup.yourNanobot")}</span>
                        <span className="block break-all text-xs leading-5 text-muted-foreground">{candidate.config_path}</span>
                        {candidate.runtime_user && <span className="mt-1 block text-xs leading-5 text-muted-foreground">{t("remote.setup.serviceAccount", { user: candidate.runtime_user })}</span>}
                      </span>
                    </label>)}
                  </fieldset>}
                  {inspection && !inspection.candidates.length && <div className="space-y-1">
                    <p className="text-ui font-medium">{t("remote.setup.notFound")}</p>
                    <p className="text-xs leading-5 text-muted-foreground">{t("remote.setup.notFoundHint")}</p>
                  </div>}
                  {inspection?.incomplete && <p className="text-xs leading-5 text-muted-foreground">{t("remote.setup.limitedSearch")}</p>}
                  {!manualLocation && <Button type="button" variant="ghost" size="sm" className="remote-action" disabled={!!busy} onClick={() => edit({ manualLocation: true })}>{t("remote.setup.manualLocation")}</Button>}
                  {locationFields}
                </div>
              ) : (
                <>
                  <SSHHostPicker inputRef={hostInput} disabled={!!busy} value={form.host} configFile={form.ssh_config} imported={commandImported}
                    suggestions={!editingProfile || form.host !== editingProfile.host || form.ssh_config !== editingProfile.ssh_config}
                    onChange={(host) => { setForm({ ...form, host }); edit({ commandImported: false, errorCode: "" }); }} onBlur={importCommand} />
                  <div>
                  <button type="button" disabled={!!busy} aria-expanded={sshOptions} aria-controls={optionsId}
                    className="flex min-h-9 items-center gap-2 rounded-xl text-ui text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => edit({ sshOptions: !sshOptions })}>
                    <ChevronDown className={cn("h-3.5 w-3.5 motion-safe:transition-transform", sshOptions && "rotate-180")} />{t("remote.connectionOptions")}
                  </button>
                  <DisclosureContent id={optionsId} open={sshOptions} className="space-y-3 pb-1 pt-3">
                  {field("ssh_config", "~/.ssh/config")}
                  {field("identity_file")}
                  <p className="text-xs leading-5 text-muted-foreground">{t("remote.setup.keyHint")}</p>
                  <RemoteField label={t("remote.sshPort")} value={form.port == null ? "" : String(form.port)} placeholder={t("remote.portPlaceholder")} type="number" min={1} max={65535} disabled={!!busy}
                    onChange={(port) => setForm({ ...form, port: port === "" ? null : Number(port) })} />
                  {field("name", form.host || t("remote.namePlaceholder"))}
                  </DisclosureContent>
                  </div>
                  {locationFields}
                </>
              )}
            </SlideSwap>
          </div>
          <div className="shrink-0 space-y-3 pt-1">
            <AnimatedPresencePanel open={Boolean(error)}>
              {error ? <div className="space-y-1">
                <RemoteAlert message={error} />
                {!fingerprint && !sshOptions && /^(ssh_|local_file_not_found)/.test(errorCode) && <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={editSSH}>{t("remote.setup.sshSettings")}</Button>}
              </div> : null}
            </AnimatedPresencePanel>
            {!fingerprint && picking && <p role="status" className="text-xs text-muted-foreground">{t("remote.setup.pickingFile")}</p>}
            <div className="remote-dialog-actions">
              {fingerprint && editorOpen && <Button type="button" variant="ghost" disabled={!!busy} className="gap-1" onClick={() => edit({ fingerprint: null, errorCode: "", inspection: null })}><ChevronLeft className="h-4 w-4" />{t("remote.back")}</Button>}
              <Button type="button" variant="ghost" onClick={closeEditor}>{t("common.cancel")}</Button>
              {fingerprint ? <Button type="button" className="col-span-2 h-auto min-h-10 whitespace-normal" disabled={!!busy} aria-busy={!!busy} onClick={() => { void trustHost(); }}>{busy && <LoadingRing className="mr-2 h-4 w-4 shrink-0" />}{t("remote.verifyConnect")}</Button>
                : <Button type="submit" className="min-w-0" aria-label={t(editorLabel)} aria-busy={!!busy} disabled={!!busy}>
                  {editorBusy && <LoadingRing className="mr-2 h-4 w-4 shrink-0" />}
                  <span role={editorBusy ? "status" : undefined} className="min-w-0">{t(editorLabel)}</span>
                </Button>}
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog open={!!confirmation?.open} onOpenChange={(open) => { if (!open && !busy) closeConfirmation(); }}>
      <DialogContent className="remote-dialog max-h-[85dvh] max-w-sm overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="leading-snug [overflow-wrap:anywhere]">
            {t(!removing ? "remote.disconnectTitle" : removalIsShared ? "remote.sameInstance.forgetTitle" : "remote.forgetTitle", { name: target?.name })}
          </DialogTitle>
          <DialogDescription>
            {t(!removing ? "remote.disconnectDescription" : removalIsShared ? "remote.sameInstance.forgetHint" : "remote.forgetDescription")}
          </DialogDescription>
        </DialogHeader>
        {removing && target && isOpen(target) && <p role="note" className="rounded-xl bg-muted/40 p-3 text-xs leading-5">{t("remote.activeForgetWarning")}</p>}
        {removing && target?.paired && <div className="space-y-2 text-xs leading-5 text-muted-foreground">
          <p>{t("remote.pair.forgetHint")}</p>
          {target.revoke_command && <CodeBlock language="bash" code={target.revoke_command} highlight={false} className="min-w-0 [&_pre]:[overflow-wrap:anywhere]" />}
        </div>}
        {error && <RemoteAlert message={error} />}
        <div className="remote-dialog-actions">
          <Button variant="ghost" disabled={!!busy} onClick={closeConfirmation}>{t("common.cancel")}</Button>
          <Button variant={removing ? "destructive" : "outline"} className={removing ? "h-auto min-h-10 min-w-0" : "min-w-0"}
            disabled={!!busy} aria-busy={!!busy} onClick={confirm}>
            {busy && <LoadingRing className="mr-2 h-4 w-4 shrink-0" />}
            <span className={removing ? "whitespace-normal break-words" : undefined}>
              {t(!removing ? "remote.disconnect" : removalIsShared ? "remote.sameInstance.forgetAction" : "remote.forget")}
            </span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  </div>;
}

function ProfileRows({ animated, children }: { animated: boolean; children: ReactNode }) {
  return animated ? <AnimatePresence initial={false}>{children}</AnimatePresence> : <>{children}</>;
}

function RemoteField({ label, onChange, action, ...props }: {
  label: string; value: string; onChange: (value: string) => void;
  action?: ReactNode;
  placeholder?: string; disabled?: boolean; type?: string; min?: number; max?: number;
}) {
  const id = useId();
  return <div className="space-y-1.5"><label htmlFor={id} className="block text-xs text-muted-foreground">{label}</label>
    <div className="flex items-center gap-1"><Input id={id} {...props} className="min-w-0" onChange={(event) => onChange(event.target.value)} autoComplete="off" spellCheck={false} />{action}</div>
  </div>;
}
