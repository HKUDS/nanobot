import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SettingsGroup, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { Check, Copy, PhoneLargeIcon, Plus, Trash2 } from "@/icons";
import {
  cancelMobilePairing, deleteMobileDevice, enableMobileLanAccess, fetchMobileDevices,
  startMobilePairing, type MobileDeviceSummary, type MobileDevicesSnapshot, type MobilePairStartResult,
} from "@/lib/api";
import { saveSecret } from "@/lib/bootstrap";
import { copyTextToClipboard } from "@/lib/clipboard";
import { useClient } from "@/providers/ClientProvider";

const platforms: Record<string, string> = { ios: "iOS", android: "Android", macos: "macOS", windows: "Windows", linux: "Linux" };
const resumeKey = "nanobot-webui.resume-mobile-pairing";
type Invite = MobilePairStartResult & { image: string };
type DialogState = "pair" | "expired" | "restart" | "lan" | null;
type Props = { onRestart: () => void; isRestarting?: boolean };

function formatEpoch(seconds: number) {
  const date = new Date(seconds * 1000);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, { dateStyle: today ? undefined : "medium", timeStyle: "short" });
}

export function MobileDevicesSettings({ onRestart, isRestarting }: Props) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const toast = useToast();
  const [snapshot, setSnapshot] = useState<MobileDevicesSnapshot>();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [removing, setRemoving] = useState<MobileDeviceSummary>();
  const [invite, setInvite] = useState<Invite>();
  const [copied, setCopied] = useState(false);
  const [paired, setPaired] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<{ id?: string; copied?: boolean } | null>(null);
  const generation = useRef(0);
  const [initialIds, setInitialIds] = useState<Set<string>>();

  const load = useCallback(async () => {
    const version = ++generation.current;
    const id = request.current?.id;
    try {
      const data = await fetchMobileDevices(getToken());
      if (generation.current !== version) return;
      setInitialIds(ids => ids ?? new Set(data.devices.map(d => d.device_id)));
      setSnapshot(data);
      const devices = data.devices.filter(item => item.revoked_at === null);
      setRemoving(current => devices.some(d => d.device_id === current?.device_id) ? current : undefined);
      if (id && request.current?.id === id && !data.pending_pairs.some(p => p.pair_id === id)) {
        request.current = null;
        setInvite(undefined);
        const matched = devices.find(d => d.pair_id === id);
        if (matched) setPaired(matched.name);
        setDialog(open => open === "pair" ? (matched ? null : "expired") : open);
      }
    } catch {
      if (generation.current === version && client.status === "open") {
        toast?.({ tone: "error", message: t("mobileDevices.loadFailed"), dedupeKey: "mobile-devices-load",
          action: { label: t("common.retry"), run: () => void load() } });
      }
    }
  }, [client, getToken, t, toast]);

  useEffect(() => {
    const unsubscribe = client.onMobileDevicesChanged(() => void load());
    const disconnect = client.onStatus(status => { if (status === "open") void load(); });
    return () => { generation.current++; disconnect(); unsubscribe(); };
  }, [client, load]);

  const discard = useCallback(() => {
    const current = request.current;
    request.current = null;
    if (current?.id && !current.copied) void cancelMobilePairing(client, current.id).catch(() => {});
  }, [client]);
  useEffect(() => discard, [discard]);

  useEffect(() => {
    if (!invite) return;
    const timer = window.setTimeout(() => void load(), (invite.expires_at - invite.created_at) * 1000);
    return () => window.clearTimeout(timer);
  }, [invite, load]);

  const start = useCallback(async () => {
    setDialog("pair");
    if (request.current) return;
    setCopied(false);
    setPaired("");
    const current: { id?: string } = {};
    request.current = current;
    try {
      const started = await startMobilePairing(client);
      if (request.current !== current) {
        await cancelMobilePairing(client, started.pair_id);
        return;
      }
      current.id = started.pair_id;
      const { default: QRCode } = await import("qrcode");
      const image = await QRCode.toDataURL(started.pairing_uri, { width: 416, margin: 2, errorCorrectionLevel: "L" });
      if (request.current === current) setInvite({ ...started, image });
    } catch {
      if (request.current !== current) return;
      discard();
      setDialog(null);
      toast?.({ tone: "error", message: t("mobileDevices.pairFailed") });
    }
  }, [client, discard, t, toast]);

  useEffect(() => {
    if (!snapshot) return;
    // Only the initiating tab should open a new invitation after the gateway reconnects.
    const saved = sessionStorage.getItem(resumeKey);
    if (!saved) return;
    const [deadline, gateway] = saved.split(":");
    if (Date.now() > Number(deadline)) sessionStorage.removeItem(resumeKey);
    else if (snapshot.lan_reachable && snapshot.gateway_id !== gateway) {
      sessionStorage.removeItem(resumeKey);
      void start();
    }
  }, [snapshot, start]);

  async function enableLan() {
    if (!snapshot) return;
    setBusy(true);
    try {
      if (!snapshot.requires_restart) {
        const { new_webui_password, ...updated } = await enableMobileLanAccess(client);
        if (new_webui_password) saveSecret(new_webui_password);
        setSnapshot(updated);
        if (updated.lan_reachable) return void start();
      }
      sessionStorage.setItem(resumeKey, `${Date.now() + 120000}:${snapshot.gateway_id}`);
      setDialog("restart");
      onRestart();
    } catch {
      setDialog(null);
      toast?.({ tone: "error", message: t("mobileDevices.lanEnableFailed") });
    } finally { setBusy(false); }
  }

  async function remove(device: MobileDeviceSummary) {
    setBusy(true);
    try {
      await deleteMobileDevice(client, device.device_id);
      await load();
    } catch {
      toast?.({ tone: "error", message: t("mobileDevices.removeFailed") });
    } finally { setBusy(false); }
  }

  function close() {
    if (!request.current?.copied) { discard(); setInvite(undefined); }
    if (dialog === "restart") sessionStorage.removeItem(resumeKey);
    setDialog(null);
  }

  if (!snapshot) return <LoadingRing className="mx-auto my-12 size-5" />;
  const devices = snapshot.devices.filter(d => d.revoked_at === null);
  const empty = devices.length === 0;
  const pairing = dialog === "pair" || dialog === "expired" || (dialog === "restart" && isRestarting);
  const add = (
    <Button type="button" size="sm" variant={empty ? "default" : "outline"} className="gap-1.5 rounded-full" disabled={busy || isRestarting}
      onClick={() => snapshot.lan_reachable ? void start() : setDialog("lan")}>
      <Plus className="size-4" />{t(empty ? "mobileDevices.connect" : "mobileDevices.add")}
    </Button>
  );
  return (
    <>
      <span role="status" className="sr-only">{paired && t("mobileDevices.paired", { name: paired })}</span>
      {empty ? (
        <div className="flex flex-col items-center gap-3 py-16 text-center">
          <PhoneLargeIcon className="size-7 text-muted-foreground" />
          <p className="text-control-label">{t("mobileDevices.emptyTitle")}</p>
          {add}
        </div>
      ) : (
        <div>
          <div className="settings-section-heading mb-2">
            <SettingsSectionTitle>{t("mobileDevices.section")}</SettingsSectionTitle>
            {add}
          </div>
          <SettingsGroup>
            {devices.map(device => (
              <div key={device.device_id} className="settings-list-row flex min-h-16 items-center justify-between gap-2 py-2 motion-safe:data-[new-device=true]:animate-[mobile-device-added_2s_ease-out]"
                data-new-device={!initialIds?.has(device.device_id)}>
                <div className="min-w-0 text-control-label [overflow-wrap:anywhere]">
                  <span>{device.name}</span>
                  <div className="mt-0.5 text-caption text-muted-foreground">
                    {t("mobileDevices.deviceMeta", { platform: platforms[device.platform] ?? device.platform, lastSeen: formatEpoch(device.last_seen_at) })}
                  </div>
                </div>
                <HoverHint content={t("mobileDevices.remove")}>
                  <Button type="button" variant="ghost" size="icon" className="-me-2 shrink-0 text-muted-foreground after:absolute hover:text-destructive"
                    disabled={busy} onClick={() => setRemoving(device)} aria-label={t("mobileDevices.removeTitle", { name: device.name })}>
                    <Trash2 className="size-4 shrink-0" />
                  </Button>
                </HoverHint>
              </div>
            ))}
          </SettingsGroup>
        </div>
      )}
      {(dialog === "lan" || removing) && <AlertDialog open onOpenChange={open => {
        if (!open) { setRemoving(undefined); setDialog(null); }
      }}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle className={compactAlert.title}>
              {removing ? t("mobileDevices.removeTitle", { name: removing.name }) : t("mobileDevices.lanConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-ui">
              {removing ? t("mobileDevices.removeDescription") : t(snapshot?.requires_restart ? "mobileDevices.restartPending" : "mobileDevices.lanConfirmDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel className={compactAlert.cancel}>{t("settings.actions.cancel")}</AlertDialogCancel>
            <AlertDialogAction className={removing ? compactAlert.destructive : undefined}
              onClick={() => removing ? void remove(removing) : void enableLan()}>
              {removing ? t("mobileDevices.remove") : t(snapshot?.requires_restart ? "settings.rows.restart" : "mobileDevices.enableLan")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
      {pairing && <Dialog open onOpenChange={open => { if (!open) close(); }}>
        <DialogContent className="max-h-[90dvh] max-w-[22rem] grid-cols-[minmax(0,1fr)] justify-items-center overflow-auto text-center">
          <DialogHeader className="items-center pe-0 text-center">
            <DialogTitle className="px-9">{t(dialog === "restart" ? "mobileDevices.restarting" : "mobileDevices.add")}</DialogTitle>
            <DialogDescription>{t(dialog === "restart" ? "mobileDevices.resume" : dialog === "expired" ? "mobileDevices.expired" : "mobileDevices.scan")}</DialogDescription>
          </DialogHeader>
          {dialog === "expired" ? (
            <Button type="button" size="sm" className="rounded-full" onClick={() => void start()}>{t("mobileDevices.regenerate")}</Button>
          ) : invite && dialog === "pair" ? (
            <>
              <img src={invite.image} alt={t("mobileDevices.qrAlt")} className="size-52 rounded-control bg-white" />
              <CopyPairingCode key={invite.pair_id} invite={invite} onCopy={() => {
                if (request.current?.id === invite.pair_id) { request.current.copied = true; setCopied(true); }
              }} />
              {copied && (
                <div className="text-caption text-muted-foreground">
                  <p>{t("mobileDevices.copiedHint")}</p>
                  <Button type="button" size="sm" variant="ghost" className="mt-1 rounded-full" onClick={async () => {
                    try {
                      await cancelMobilePairing(client, invite.pair_id);
                      if (request.current?.id === invite.pair_id) { discard(); setInvite(undefined); setDialog(null); }
                    } catch { toast?.({ tone: "error", message: t("mobileDevices.cancelFailed") }); }
                  }}>{t("mobileDevices.invalidate")}</Button>
                </div>
              )}
            </>
          ) : <LoadingRing className="my-8 size-5" />}
        </DialogContent>
      </Dialog>}
    </>
  );
}

function CopyPairingCode({ invite, onCopy }: { invite: Invite; onCopy: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    if (!checked) return;
    const timer = window.setTimeout(() => setChecked(false), 1800);
    return () => window.clearTimeout(timer);
  }, [checked]);
  return (
    <Button type="button" variant="ghost" size="sm" className="gap-1.5 rounded-full text-ui text-muted-foreground" onClick={async () => {
      if (await copyTextToClipboard(invite.pairing_code)) { onCopy(); setChecked(true); }
      else toast?.({ tone: "error", message: t("mobileDevices.copyFailed") });
    }}>
      {checked ? <Check className="size-4" /> : <Copy className="size-4" />}
      {t(checked ? "mobileDevices.copied" : "mobileDevices.copyCode")}
    </Button>
  );
}
