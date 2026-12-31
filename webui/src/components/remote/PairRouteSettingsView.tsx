import { AnimatePresence, m } from "motion/react";
import { Check } from "@/icons";
import { CheckMotion, RemoteAlert } from "./RemoteFeedback";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import {
  AnimatedPresencePanel,
  BlurMorph,
  useMotionAllowed,
} from "@/components/ui/motion-primitives";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { RemoteProfile } from "@/lib/remote-instances";

interface PairRouteSettingsViewProps {
  hasSavedRoute: boolean;
  routes: Array<Pick<RemoteProfile, "id" | "name">>;
  route: string;
  original: string;
  busy: boolean;
  error: string;
  saved: boolean;
  showHint?: boolean;
  onRouteChange: (route: string) => void;
  onSave: () => void;
}

export function PairRouteSettingsView({
  hasSavedRoute, routes, route, original, busy, error, saved, showHint = true, onRouteChange, onSave,
}: PairRouteSettingsViewProps) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  const status = {
    role: "status", className: "mr-auto flex items-center gap-1.5 text-xs text-muted-foreground",
    children: <><CheckMotion fade={false} className="inline-flex text-emerald-600 dark:text-emerald-400">
      <Check aria-hidden className="h-3.5 w-3.5" />
    </CheckMotion>{t("remote.saved")}</>,
  };
  const hidden = { opacity: 0, x: -4, filter: "blur(2px)" };
  return <div className="space-y-3">
    {showHint && <p className="text-xs leading-5 text-muted-foreground">{t("remote.pair.routeHint")}</p>}
    <Select value={route} onValueChange={onRouteChange} disabled={busy}><SelectTrigger className="w-full min-w-0" aria-label={t("remote.pair.route")}><SelectValue /></SelectTrigger>
      <SelectContent>
        {hasSavedRoute && <SelectItem value="saved">{t("remote.pair.savedRoute")}</SelectItem>}
        <SelectItem value="direct">{t("remote.pair.direct")}</SelectItem>
        {routes.map((profile) => <SelectItem key={profile.id} value={profile.id} className="h-auto min-h-9 max-w-[calc(100vw-3rem)] py-2 [overflow-wrap:anywhere]">{profile.name}</SelectItem>)}
      </SelectContent>
    </Select>
    <AnimatedPresencePanel open={Boolean(error)}>
      {error ? <RemoteAlert message={error} /> : null}
    </AnimatedPresencePanel>
    <div className="flex flex-wrap items-center justify-end gap-3">
      {allowed ? <AnimatePresence initial={false}>
        {saved && <m.p key="saved" {...status} initial={hidden} exit={hidden}
          animate={{ opacity: 1, x: 0, filter: "blur(0px)" }} transition={{ duration: 0.16, ease: MOTION_EASE }} />}
      </AnimatePresence> : saved && <p {...status} />}
      <Button className="remote-action" size="sm" disabled={busy || route === original || route === "saved"} aria-busy={busy} onClick={onSave}>
        {busy && <LoadingRing className="mr-2 h-4 w-4" />}
        <BlurMorph contentKey={busy ? "saving" : "save"}>
          {t(busy ? "remote.saving" : "remote.save")}
        </BlurMorph>
      </Button>
    </div>
  </div>;
}
