import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SettingsGroup, SettingsRow } from "@/components/settings/shared/SettingsControls";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { Copy, RefreshCw, Trash2 } from "@/icons";
import {
  cancelMobilePairing, deleteMobileDevice, enableMobileLanAccess, fetchMobileDevices, revokeMobileDevice,
  startMobilePairing, type MobileDeviceSummary, type MobileDevicesSnapshot, type MobilePairStartResult,
} from "@/lib/api";
import { copyTextToClipboard } from "@/lib/clipboard";
import { useClient } from "@/providers/ClientProvider";

type Pairing = "loading" | "expired" | (MobilePairStartResult & { image: string });
type Props = { onRestartNeeded?: () => void; onRestart?: () => void; isRestarting?: boolean };

const platforms: Record<string, string> = { ios: "iOS", android: "Android", macos: "macOS", windows: "Windows", linux: "Linux" };

function formatEpoch(seconds: number) {
  const date = new Date(seconds * 1000);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, { dateStyle: today ? undefined : "medium", timeStyle: "short" });
}

export function MobileDevicesSettings({ onRestartNeeded, onRestart, isRestarting }: Props) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const toast = useToast();
  const [snapshot, setSnapshot] = useState<MobileDevicesSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"lan" | MobileDeviceSummary | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const activePair = useRef<{ id?: string } | null>(null);
  const invite = typeof pairing === "object" ? pairing : null;

  const read = useCallback(async () => fetchMobileDevices(await getToken()), [getToken]);
  const load = useCallback(async () => {
    setBusy(true);
    try {
      setSnapshot(await read());
    } catch {
      toast?.({ tone: "error", message: t("mobileDevices.loadFailed"), dedupeKey: "mobile-devices-load" });
    } finally {
      setBusy(false);
    }
  }, [read, t, toast]);

  const cancelPair = useCallback(() => {
    const id = activePair.current?.id;
    activePair.current = null;
    if (id) void cancelMobilePairing(client, id).catch(() => {});
  }, [client]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => cancelPair, [cancelPair]);

  useEffect(() => {
    if (!invite) return;
    const request = activePair.current;
    let stopped = false;
    let timer: number;
    async function check() {
      const data = await read().catch(() => null);
      if (stopped || activePair.current !== request) return;
      if (data && !data.pending_pairs.some(pair => pair.pair_id === request?.id)) {
        setSnapshot(data);
        activePair.current = null;
        const device = data.devices.find(item => item.pair_id === request?.id);
        setPairing(device ? null : "expired");
        if (device) toast?.({ tone: "success", message: t("mobileDevices.paired", { name: device.name }) });
        return;
      }
      timer = window.setTimeout(check, 1500);
    }
    timer = window.setTimeout(check, 1500);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [invite, read, t, toast]);

  async function start() {
    const request = { id: activePair.current?.id };
    activePair.current = request;
    setPairing("loading");
    try {
      const started = await startMobilePairing(client, { replace_pair_id: request.id });
      if (activePair.current !== request) {
        await cancelMobilePairing(client, started.pair_id);
        return;
      }
      request.id = started.pair_id;
      const { default: QRCode } = await import("qrcode");
      const image = await QRCode.toDataURL(started.pairing_uri, { width: 384, margin: 2, errorCorrectionLevel: "L" });
      if (activePair.current === request) setPairing({ ...started, image });
    } catch {
      if (activePair.current !== request) return;
      cancelPair();
      setPairing(null);
      toast?.({ tone: "error", message: t("mobileDevices.pairFailed") });
    }
  }

  async function copy(code: string) {
    const ok = await copyTextToClipboard(code);
    toast?.({ tone: ok ? "success" : "error", message: ok ? t("mobileDevices.copied") : t("mobileDevices.copyFailed") });
  }

  async function enableLan() {
    setBusy(true);
    try {
      const updated = await enableMobileLanAccess(client);
      setSnapshot(updated);
      if (updated.requires_restart) onRestartNeeded?.();
    } catch {
      toast?.({ tone: "error", message: t("mobileDevices.lanEnableFailed") });
    } finally {
      setBusy(false);
    }
  }

  async function removeAccess(device: MobileDeviceSummary) {
    const revoked = device.revoked_at !== null;
    setBusy(true);
    try {
      await (revoked ? deleteMobileDevice : revokeMobileDevice)(client, device.device_id);
      toast?.({ tone: "success", message: t(revoked ? "mobileDevices.deleted" : "mobileDevices.revoked", { name: device.name }) });
      await load();
    } catch {
      toast?.({ tone: "error", message: t(revoked ? "mobileDevices.deleteFailed" : "mobileDevices.revokeFailed") });
    } finally {
      setBusy(false);
    }
  }

  const devices = snapshot?.devices ?? [];
  const activeCount = devices.filter(d => d.revoked_at === null).length;
  const restart = snapshot?.requires_restart;
  const blocked = snapshot && !snapshot.lan_reachable;
  const lan = confirm === "lan";
  return (
    <>
      <SettingsGroup>
        <SettingsRow
          title={blocked ? (
            <span className="block max-w-[20rem] text-ui">
              {restart ? t("mobileDevices.restartPending") : t("mobileDevices.loopbackWarning", { host: snapshot.listening_host })}
            </span>
          ) : t("mobileDevices.pairTitle")}
          description={blocked ? undefined : t("mobileDevices.pairDescription", { count: activeCount })}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {(!blocked || devices.length > 0) && (
              <HoverHint content={t("mobileDevices.refresh")}>
                <Button type="button" variant="ghost" size="icon" className="after:absolute" disabled={busy} onClick={() => void load()}
                  aria-label={t("mobileDevices.refresh")}>
                  {busy ? <LoadingRing className="size-4 shrink-0" /> : <RefreshCw className="size-4 shrink-0" />}
                </Button>
              </HoverHint>
            )}
            <Button type="button" size="sm" variant="outline" className="rounded-full" disabled={busy || !snapshot || isRestarting}
              onClick={() => restart ? onRestart?.() : blocked ? setConfirm("lan") : void start()}>
              {restart ? t("settings.rows.restart") : blocked ? t("mobileDevices.enableLan") : t("mobileDevices.pairButton")}
            </Button>
          </div>
        </SettingsRow>
        {devices.map(device => (
          <SettingsRow key={device.device_id} title={
            <span className="block [overflow-wrap:anywhere]">
              {device.name}
              <span className="mt-0.5 block text-caption text-muted-foreground">
                {t("mobileDevices.deviceMeta", {
                  platform: platforms[device.platform] ?? device.platform,
                  status: device.revoked_at === null ? t("mobileDevices.statusActive") : t("mobileDevices.statusRevoked"),
                  lastSeen: formatEpoch(device.last_seen_at),
                })}
              </span>
            </span>
          }>
            {device.revoked_at === null ? (
              <Button type="button" variant="outline" size="sm" className="rounded-full" disabled={busy} onClick={() => setConfirm(device)}>
                {t("mobileDevices.revoke")}
              </Button>
            ) : (
              <HoverHint content={t("mobileDevices.delete")}>
                <Button type="button" variant="ghost" size="icon" className="after:absolute" disabled={busy} onClick={() => void removeAccess(device)}
                  aria-label={t("mobileDevices.delete")}>
                  <Trash2 className="size-4 shrink-0" />
                </Button>
              </HoverHint>
            )}
          </SettingsRow>
        ))}
      </SettingsGroup>

      <AlertDialog open={!!confirm} onOpenChange={open => { if (!open) setConfirm(null); }}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle className={compactAlert.title}>
              {lan ? t("mobileDevices.lanConfirmTitle") : t("mobileDevices.revokeTitle", { name: confirm?.name })}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-ui">
              {lan ? t("mobileDevices.lanConfirmDescription") : t("mobileDevices.revokeDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel className={compactAlert.cancel}>{t("settings.actions.cancel")}</AlertDialogCancel>
            <AlertDialogAction className={lan ? undefined : compactAlert.destructive}
              onClick={() => lan ? void enableLan() : confirm && void removeAccess(confirm)}>
              {lan ? t("mobileDevices.enableLan") : t("mobileDevices.revoke")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={!!pairing} onOpenChange={open => {
        if (!open) { cancelPair(); setPairing(null); void load(); }
      }}>
        <DialogContent className="max-h-[90dvh] max-w-[25rem] grid-cols-[minmax(0,1fr)] overflow-y-auto">
          <DialogHeader className="items-center text-center sm:text-center">
            <DialogTitle>{t("mobileDevices.dialogTitle")}</DialogTitle>
            <DialogDescription>{t(pairing === "expired" ? "mobileDevices.expired" : "mobileDevices.dialogDescription")}</DialogDescription>
          </DialogHeader>
          {invite ? (
            <>
              <img src={invite.image} alt={t("mobileDevices.qrAlt")} className="mx-auto size-52 rounded-control bg-white p-2" />
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-caption">
                <dt className="text-muted-foreground">{t("mobileDevices.lanUrls")}</dt>
                <dd className="select-text space-y-1 text-end [overflow-wrap:anywhere]">
                  {invite.urls.map(url => <div dir="ltr" key={url}>{url}</div>)}
                </dd>
                <dt className="text-muted-foreground">{t("mobileDevices.expiresAt")}</dt>
                <dd className="text-end tabular-nums">{formatEpoch(invite.expires_at)}</dd>
              </dl>
            </>
          ) : pairing === "loading" && <div className="grid h-52 place-items-center"><LoadingRing className="size-5" /></div>}
          <DialogFooter className="flex-row flex-wrap items-center gap-2 sm:space-x-0">
            {pairing === "expired" ? (
              <Button type="button" size="sm" className="rounded-full" onClick={() => void start()}>{t("mobileDevices.regenerate")}</Button>
            ) : (
              <>
                <HoverHint content={t("mobileDevices.regenerate")}>
                  <Button type="button" variant="ghost" size="icon" className="me-auto after:absolute" aria-label={t("mobileDevices.regenerate")}
                    onClick={() => void start()} disabled={!invite}>
                    <RefreshCw className="size-4 shrink-0" />
                  </Button>
                </HoverHint>
                <Button type="button" variant="outline" size="sm" className="gap-1.5 rounded-full" disabled={!invite}
                  onClick={() => invite && void copy(invite.pairing_code)}>
                  <Copy className="size-4" />
                  {t("mobileDevices.copyCode")}
                </Button>
                <DialogClose asChild>
                  <Button type="button" size="sm" className="rounded-full">{t("mobileDevices.done")}</Button>
                </DialogClose>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
