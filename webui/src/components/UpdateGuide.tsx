import { useState } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon } from "@/components/ui/motion-primitives";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "@/icons";

import { Button } from "@/components/ui/button";
import { fetchSettings, type UpdateGuide as Guide } from "@/lib/api";
import { copyTextToClipboard } from "@/lib/clipboard";

export function UpdateDocs({ href, guide = false }: { href: string; guide?: boolean }) {
  const { t } = useTranslation();
  return <a href={href} target="_blank" rel="noreferrer"
    className={`${guide ? "" : "mt-3"} inline-flex items-center gap-1 rounded-md text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}>
    {t("updates.ownerGuide")}{guide && <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />}
  </a>;
}

export function DismissUpdate({ onClick, className = "" }: { onClick: () => void; className?: string }) {
  const { t } = useTranslation();
  return <button type="button" onClick={onClick}
    className={`${className} inline-flex w-full items-center justify-center rounded-full py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}>
    {t("settings.about.dismissUpdate")}
  </button>;
}

function CopyCommandBlock({ command, label }: { command: string; label: string }) {
  const { t } = useTranslation();
  const [copy, setCopy] = useState<"idle" | "pending" | "copied" | "failed">("idle");
  return <div className="space-y-1">
    <div className="overflow-hidden rounded-xl bg-muted/50">
      <div className="flex items-center justify-between gap-2 border-b border-border/40 px-3.5 py-1.5">
        <span className="text-[11.5px] font-medium text-muted-foreground">{label}</span>
        <button type="button" disabled={copy === "pending"} aria-busy={copy === "pending"} onClick={async () => {
          setCopy("pending");
          setCopy(await copyTextToClipboard(command) ? "copied" : "failed");
        }} className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-muted-foreground transition-[color,background-color,transform] duration-150 hover:bg-foreground/[0.06] hover:text-foreground motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
          <MorphCopyIcon copied={copy === "copied"} className="h-3 w-3" />
          <BlurMorph contentKey={copy === "copied" ? "copied" : "copy"}>
            {t(copy === "copied" ? "remote.pair.copied" : "remote.pair.copy")}
          </BlurMorph>
        </button>
      </div>
      <pre aria-label={label} className="select-all overflow-x-auto whitespace-pre-wrap break-all px-3.5 py-2.5 font-mono text-xs leading-5 text-foreground">
        <code>{command}</code>
      </pre>
    </div>
    <AnimatedPresencePanel open={copy === "failed"}>
      {copy === "failed" ? <p role="status" className="text-xs text-destructive">{t("remote.pair.copyFailed")}</p> : null}
    </AnimatedPresencePanel>
  </div>;
}

export function UpdateGuide({ guide, token, targetVersion, docsHref, onClose, onDismissNotice }: {
  guide: Guide;
  token: string;
  targetVersion: string;
  docsHref: string;
  onClose: () => void;
  onDismissNotice?: () => void;
}) {
  const { t } = useTranslation();
  // The dialog keys this local result by credential and plan, so a late check cannot affect the next guide.
  const [result, setResult] = useState<"checking" | { text: string; color: string } | null>(null);
  const checking = result === "checking";
  const status = !checking && result;
  const check = async () => {
    if (checking) return;
    setResult("checking");
    const feedback = new Promise(resolve => setTimeout(resolve, 400));
    try {
      const settings = await fetchSettings(token).finally(() => feedback);
      const version = settings.version?.current;
      if (!version) throw new Error("No running version");
      const matched = version === targetVersion;
      setResult({
        text: t(matched ? "updates.guide.verified" : "updates.guide.observed", { version, target: targetVersion }),
        color: matched ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
      });
    } catch {
      setResult({ text: t("updates.guide.checkFailed"), color: "text-destructive" });
    }
  };

  return <div className="mt-4 flex flex-col gap-3.5 text-[13px] leading-5">
    <div className="rounded-xl bg-muted/45 px-3.5 py-2.5">
      <p className="truncate text-xs font-medium text-foreground">{t("updates.guide.host", { host: guide.host })}</p>
      <p className="mt-0.5 break-all font-mono text-xs text-muted-foreground">{guide.environment}</p>
    </div>
    {guide.update_command && <CopyCommandBlock command={guide.update_command} label={t("updates.guide.updateCommand")} />}
    <AnimatedPresencePanel open={Boolean(status)}>
      {status && <p role="status" className={`text-xs leading-5 ${status.color}`}>{status.text}</p>}
    </AnimatedPresencePanel>
    <div className="flex items-center justify-between gap-2 pt-1">
      <UpdateDocs href={docsHref} guide />
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" aria-disabled={checking} aria-busy={checking} className={`h-9 rounded-full px-4 text-[13px] ${checking ? "opacity-60" : ""}`} onClick={() => void check()}>
          {checking && <LoadingRing className="mr-1.5 h-3.5 w-3.5" />}
          <BlurMorph contentKey={checking ? "checking" : "check"}>
            {t(checking ? "settings.about.checking" : "updates.guide.check")}
          </BlurMorph>
        </Button>
        <Button size="sm" variant="default" className="h-9 rounded-full px-4 text-[13px]" onClick={onClose}>{t("updates.close")}</Button>
      </div>
    </div>
    {onDismissNotice && <DismissUpdate onClick={onDismissNotice} />}
  </div>;
}
