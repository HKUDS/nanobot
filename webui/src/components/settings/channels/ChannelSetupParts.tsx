import { useEffect, useRef, useState } from "react";
import { ChevronDown, Clipboard } from "@/icons";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";

import { channelUiPresentation } from "@/channel-plugins/registry";
import { Button } from "@/components/ui/button";
import { MorphCopyIcon } from "@/components/ui/motion-primitives";
import {
  type ChannelProviderPreset,
  type ChannelSetupPresentation,
} from "@/channel-plugins/catalog";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { NanobotFeatureInfo } from "@/lib/types";

export function ChannelAdvancedButton({ open, panelId, onClick }: {
  open: boolean;
  panelId: string;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button type="button" aria-expanded={open} aria-controls={panelId} onClick={onClick}
      className="inline-flex min-h-8 items-center gap-1.5 rounded px-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-offset-2">
      {t("settings.channels.advanced", "Advanced")}
      <ChevronDown className={cn("h-3.5 w-3.5 transition-transform motion-reduce:transition-none", open && "rotate-180")} aria-hidden />
    </button>
  );
}

export function useChannelCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  function markCopied(id: string) {
    setCopied(id);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(null), 1600);
  }
  return { copied, markCopied };
}

export function ChannelSetupActions({
  feature,
  setup,
  onNotice,
}: {
  feature: NanobotFeatureInfo;
  setup: ChannelSetupPresentation;
  onNotice: (message: string | null) => void;
}) {
  const { t } = useTranslation();
  const { copied, markCopied } = useChannelCopy();
  async function copy(action: NonNullable<ChannelSetupPresentation["actions"]>[number]) {
    if (!action.copyText) return;
    const ok = await copyTextToClipboard(action.copyText);
    if (ok) markCopied(action.id);
    onNotice(t(ok ? "settings.channels.helperCopied" : "settings.channels.helperCopyFailed", {
      name: action.label,
      defaultValue: ok ? "{{name}} copied." : "Could not copy {{name}}.",
    }));
  }

  if (!setup.actions?.length) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {setup.actions.map((action) => (
        <Button
          key={action.id}
          type="button"
          size="sm"
          variant="secondary"
          className="h-8 rounded-full bg-background/80 px-3.5 text-[12px] font-semibold settings-hover"
          onClick={() => void copy(action)}
        >
          {action.copyText ? (
            <MorphCopyIcon
              copied={copied === action.id}
              icon={Clipboard}
              className="mr-1.5 h-3.5 w-3.5"
            />
          ) : null}
          {action.label}
        </Button>
      ))}
      <span className="sr-only">
        {channelUiPresentation(feature.name, feature.webui)?.displayName ?? feature.display_name}
      </span>
    </div>
  );
}
export function ChannelProviderPresets({
  presets,
  onApply,
  label,
  disabled = false,
}: {
  presets: ChannelProviderPreset[];
  onApply: (preset: ChannelProviderPreset) => void;
  label?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  if (!presets.length) return null;
  const title = label ?? t("settings.channels.providerPreset", { defaultValue: "Provider" });
  return (
    <div role="group" aria-label={title} className="flex flex-wrap items-center gap-2 sm:grid sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] sm:gap-4">
      <span className="text-[11px] font-medium text-foreground/85">{title}</span>
      <div className="flex flex-wrap gap-1.5">
        {presets.map((preset) => (
          <Button
            key={preset.id}
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            className="h-8 rounded-full px-2.5 text-[12px] font-medium"
            onClick={() => onApply(preset)}
          >
            {preset.label}
          </Button>
        ))}
      </div>
    </div>
  );
}
