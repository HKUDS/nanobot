import { useTranslation } from "react-i18next";

import { ProxySettingsControl } from "@/components/settings/shared/ProxySettingsControl";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import type { McpPresetInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export function McpProxySettings({ preset, draft, busy, saving, onChange, onApply, onConfigure }: {
  preset: McpPresetInfo;
  draft?: string;
  busy: boolean;
  saving: boolean;
  onChange: (checked: boolean) => void;
  onApply: (checked: boolean) => void;
  onConfigure?: () => void;
}) {
  const { t } = useTranslation();
  const saved = preset.use_proxy ?? false;
  const checked = draft === undefined ? saved : draft === "true";
  const dirty = preset.installed && checked !== saved;
  // Runtime feedback belongs to the saved setting, not to an unsubmitted edit.
  const reported = preset.installed && !dirty ? preset.proxy_apply_status : undefined;
  const phase = saving ? "saving" : reported;
  const feedbackKeys = {
    saving: "settings.mcp.proxySaving",
    applying: "settings.mcp.proxyApplying",
    applied: saved ? "settings.mcp.proxyAppliedOn" : "settings.mcp.proxyAppliedOff",
    failed: "settings.mcp.proxyApplyFailed",
  } as const;
  const action = dirty && !saving ? "settings.mcp.applyProxyChange" : phase === "failed" ? "common.retry" : undefined;

  return (
    <div className="rounded-control bg-muted/40 px-4 py-3.5">
      <ProxySettingsControl
        checked={checked}
        disabled={busy}
        onChange={onChange}
        onConfigure={onConfigure}
      />
      <div className={cn("flex flex-wrap items-center justify-between gap-2", (phase || action) && "mt-3 border-t border-border/45 pt-3")}>
        <p role="status" className={cn("flex items-center gap-2 text-[12.5px] text-muted-foreground", phase === "failed" && "text-destructive")}>
          {(phase === "saving" || phase === "applying") && <LoadingRing className="h-3.5 w-3.5 shrink-0" />}
          {phase && t(feedbackKeys[phase])}
        </p>
        {action && (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onApply(checked)}
            className="h-8 rounded-full bg-background px-3 text-[12.5px] font-semibold">
            {t(action)}
          </Button>
        )}
      </div>
    </div>
  );
}
