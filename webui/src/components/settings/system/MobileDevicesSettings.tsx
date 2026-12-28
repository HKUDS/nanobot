import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import QRCode from "qrcode";

import { SettingsGroup, SettingsRow } from "@/components/settings/shared/SettingsControls";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useToast } from "@/components/ui/toast";
import { Check, Copy, Plus, RefreshCw, ShieldAlert, ShieldCheck, Trash2 } from "@/icons";
import {
  cancelMobilePairing,
  deleteMobileDevice,
  enableMobileLanAccess,
  fetchMobileDevices,
  revokeMobileDevice,
  startMobilePairing,
  type MobileDeviceSummary,
  type MobileDevicesSnapshot,
  type MobilePairStartResult,
} from "@/lib/api";
import { copyTextToClipboard } from "@/lib/clipboard";
import { useClient } from "@/providers/ClientProvider";

function formatEpoch(epochSec: number): string {
  if (!epochSec) return "-";
  try {
    return new Date(epochSec * 1000).toLocaleString();
  } catch {
    return "-";
  }
}

export function MobileDevicesSettings({ onRestartNeeded }: { onRestartNeeded?: () => void }) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const toast = useToast();

  const [snapshot, setSnapshot] = useState<MobileDevicesSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const [pairing, setPairing] = useState<MobilePairStartResult | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>("");
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const token = await getToken();
      const data = await fetchMobileDevices(token);
      setSnapshot(data);
    } catch {
      toast?.({ tone: "error", message: t("mobileDevices.loadFailed"), dedupeKey: "mobile-devices-load" });
    } finally {
      setLoading(false);
    }
  }, [getToken, t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleStartPair = useCallback(async () => {
    setBusyId("pair");
    setPairOpen(true);
    setPairing(null);
    setQrDataUrl("");
    try {
      const started = await startMobilePairing(client);
      setPairing(started);
      const dataUrl = await QRCode.toDataURL(started.pairing_uri, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: "L",
      });
      setQrDataUrl(dataUrl);
      void load();
    } catch {
      setPairOpen(false);
      toast?.({ tone: "error", message: t("mobileDevices.pairFailed"), dedupeKey: "mobile-devices-pair" });
    } finally {
      setBusyId(null);
    }
  }, [client, load, t, toast]);

  const handleClosePair = useCallback(async (open: boolean) => {
    setPairOpen(open);
    if (!open && pairing) {
      const pairId = pairing.pair_id;
      setPairing(null);
      setQrDataUrl("");
      try {
        await cancelMobilePairing(client, pairId);
      } catch {
        // Pairing may already have been redeemed or expired.
      }
      void load();
    }
  }, [client, load, pairing]);

  const handleCopyCode = useCallback(async () => {
    if (!pairing) return;
    const ok = await copyTextToClipboard(pairing.pairing_code);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      toast?.({ tone: "success", message: t("mobileDevices.copied"), dedupeKey: "mobile-devices-copy" });
    }
  }, [pairing, t, toast]);

  const handleEnableLan = useCallback(async () => {
    setBusyId("lan");
    try {
      const updated = await enableMobileLanAccess(client);
      setSnapshot(updated);
      if (updated.requires_restart) {
        onRestartNeeded?.();
      }
      toast?.({
        tone: "success",
        message: updated.requires_restart ? t("mobileDevices.lanEnabledRestart") : t("mobileDevices.lanAlreadyEnabled"),
        dedupeKey: "mobile-devices-lan",
      });
    } catch {
      toast?.({ tone: "error", message: t("mobileDevices.lanEnableFailed"), dedupeKey: "mobile-devices-lan" });
    } finally {
      setBusyId(null);
    }
  }, [client, onRestartNeeded, t, toast]);

  const handleRevoke = useCallback(async (device: MobileDeviceSummary) => {
    setBusyId(device.device_id);
    try {
      await revokeMobileDevice(client, device.device_id);
      toast?.({ tone: "success", message: t("mobileDevices.revoked", { name: device.name }) });
      await load();
    } catch {
      toast?.({ tone: "error", message: t("mobileDevices.revokeFailed") });
    } finally {
      setBusyId(null);
    }
  }, [client, load, t, toast]);

  const handleDelete = useCallback(async (device: MobileDeviceSummary) => {
    setBusyId(device.device_id);
    try {
      await deleteMobileDevice(client, device.device_id);
      toast?.({ tone: "success", message: t("mobileDevices.deleted", { name: device.name }) });
      await load();
    } catch {
      toast?.({ tone: "error", message: t("mobileDevices.deleteFailed") });
    } finally {
      setBusyId(null);
    }
  }, [client, load, t, toast]);

  const devices = snapshot?.devices ?? [];
  const activeCount = devices.filter((d) => d.revoked_at === null).length;

  return (
    <>
      <SettingsGroup>
        <SettingsRow
          title={t("mobileDevices.pairTitle")}
          description={
            snapshot && !snapshot.lan_reachable
              ? t("mobileDevices.loopbackWarning", { host: snapshot.listening_host })
              : t("mobileDevices.pairDescription", { count: activeCount })
          }
        >
          <div className="flex items-center gap-2">
            {snapshot && !snapshot.lan_reachable ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
                disabled={busyId !== null}
                onClick={() => void handleEnableLan()}
              >
                {busyId === "lan" ? <LoadingRing className="size-3.5" /> : <ShieldAlert className="size-3.5" />}
                {t("mobileDevices.enableLan")}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading || busyId !== null}
              onClick={() => void load()}
              aria-label={t("mobileDevices.refresh")}
            >
              <RefreshCw className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              disabled={busyId !== null}
              onClick={() => void handleStartPair()}
            >
              <Plus className="size-3.5" />
              {t("mobileDevices.pairButton")}
            </Button>
          </div>
        </SettingsRow>
        {devices.map((device) => {
          const isRevoked = device.revoked_at !== null;
          return (
            <SettingsRow
              key={device.device_id}
              title={(
                <span className="inline-flex items-center gap-1.5">
                  {isRevoked ? (
                    <ShieldAlert className="size-3.5 text-muted-foreground" />
                  ) : (
                    <ShieldCheck className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span>{device.name}</span>
                </span>
              )}
              description={t("mobileDevices.deviceMeta", {
                platform: device.platform,
                status: isRevoked ? t("mobileDevices.statusRevoked") : t("mobileDevices.statusActive"),
                lastSeen: formatEpoch(device.last_seen_at),
              })}
            >
              <div className="flex items-center gap-1.5">
                {!isRevoked ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busyId !== null}
                    onClick={() => void handleRevoke(device)}
                  >
                    {t("mobileDevices.revoke")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busyId !== null}
                  onClick={() => void handleDelete(device)}
                  aria-label={t("mobileDevices.delete")}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </SettingsRow>
          );
        })}
      </SettingsGroup>

      <Dialog open={pairOpen} onOpenChange={(open) => void handleClosePair(open)}>
        <DialogContent className="max-w-md overflow-hidden">
          <DialogHeader className="min-w-0">
            <DialogTitle>{t("mobileDevices.dialogTitle")}</DialogTitle>
            <DialogDescription>{t("mobileDevices.dialogDescription")}</DialogDescription>
          </DialogHeader>
          <div className="flex min-w-0 flex-col items-center gap-4 py-2">
            {qrDataUrl ? (
              <img
                src={qrDataUrl}
                alt={t("mobileDevices.qrAlt")}
                className="size-56 shrink-0 rounded-xl border border-border bg-white p-2"
              />
            ) : (
              <div className="flex size-56 shrink-0 items-center justify-center rounded-xl border border-border bg-muted/40">
                <LoadingRing className="size-6" />
              </div>
            )}
            {pairing ? (
              <div className="w-full min-w-0 space-y-2 text-xs text-muted-foreground">
                {!pairing.lan_reachable ? (
                  <p className="rounded-lg border border-border bg-muted/60 px-3 py-2 text-foreground/85">
                    {t("mobileDevices.loopbackWarning", { host: pairing.listening_host })}
                  </p>
                ) : null}
                <div className="flex min-w-0 items-start justify-between gap-3">
                  <span className="shrink-0">{t("mobileDevices.lanUrls")}</span>
                  <ul dir="ltr" className="min-w-0 space-y-1 text-end font-mono text-foreground [overflow-wrap:anywhere]">
                    {pairing.urls.length ? pairing.urls.map((url) => <li key={url}>{url}</li>) : <li>-</li>}
                  </ul>
                </div>
                <div className="flex min-w-0 items-center justify-between gap-3">
                  <span className="shrink-0">{t("mobileDevices.expiresAt")}</span>
                  <span className="shrink-0 text-foreground">{formatEpoch(pairing.expires_at)}</span>
                </div>
                <div className="flex min-w-0 items-center gap-2 pt-1">
                  <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                    {pairing.pairing_code}
                  </code>
                  <Button type="button" variant="outline" size="sm" className="shrink-0 gap-1.5" onClick={() => void handleCopyCode()}>
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {t("mobileDevices.copyCode")}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className="gap-1.5" onClick={() => void handleStartPair()} disabled={busyId === "pair"}>
              <RefreshCw className="size-3.5" />
              {t("mobileDevices.regenerate")}
            </Button>
            <DialogClose asChild>
              <Button type="button">{t("mobileDevices.done")}</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
