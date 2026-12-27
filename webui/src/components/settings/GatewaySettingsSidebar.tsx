import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { SettingsSidebar } from "@/components/settings/SettingsSidebar";
import type { SettingsExitGuard } from "@/components/settings/contracts";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { stopGatewayInstance } from "@/lib/api";
import { useClient } from "@/providers/ClientProvider";

export function GatewaySettingsSidebar({ requestExit, ...sidebar }: ComponentProps<typeof SettingsSidebar> & {
  requestExit: SettingsExitGuard;
}) {
  const { client, webuiCapabilities } = useClient();
  const supported = webuiCapabilities.includes("webui.gateway-stop.v1");
  const { t } = useTranslation();
  const beginAttempt = useToastAttempt(client);
  const [connected, setConnected] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const connection = useRef(0);
  useEffect(() => {
    if (!supported) return;
    const off = client.onStatus((status) => {
      connection.current++;
      setConnected(status === "open");
      setConfirming(false);
      setStopping(false);
    });
    return () => { connection.current++; off(); };
  }, [client, supported]);

  const confirm = () => {
    const confirmedConnection = connection.current;
    const attempt = beginAttempt();
    requestExit(async () => {
      if (!attempt.current() || connection.current !== confirmedConnection || client.status !== "open") return;
      setStopping(true);
      try {
        await stopGatewayInstance(client);
        attempt.show?.({ message: t("app.system.stopAccepted"), tone: "success" });
      } catch (error) {
        if (attempt.current()) setStopping(false);
        attempt.show?.({ message: t("app.system.stopUnconfirmed"), tone: "error",
          detail: error instanceof Error ? error.message : undefined });
      }
    });
  };

  return <>
    <SettingsSidebar {...sidebar} onStopInstance={supported && connected ? (button) => {
      trigger.current = button;
      setConfirming(true);
    } : undefined} stopDisabled={stopping || sidebar.isRestarting} />
    <AlertDialog open={supported && connected && confirming} onOpenChange={setConfirming}>
      <AlertDialogContent className={compactAlert.content} onCloseAutoFocus={(event) => {
        event.preventDefault();
        trigger.current?.focus();
      }}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{t("app.system.stopConfirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{t("app.system.stopConfirmDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel}>{t("settings.actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={confirm} className={compactAlert.destructive}>
            {t("app.system.stopInstance")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
