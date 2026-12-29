import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { INLINE_TOKEN_HIGHLIGHT_COLOR, InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import { splitInlineText } from "@/components/SkillReferenceText";
import { FileTextLargeIcon, ImageLargeIcon, VideoLargeIcon } from "@/icons";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { logoFallbackUrls } from "@/lib/provider-brand";
import { sessionHandleColor } from "@/lib/session-handle";
import type { CliAppInfo, McpPresetInfo, SessionMention } from "@/lib/types";
import { cn } from "@/lib/utils";
import { composerMentionLabel, isCapabilityMentionStart, type CapabilityMentionSegment } from "@/lib/composer-mention-text";

export function capabilityInitials(app: Pick<CliAppInfo, "name" | "display_name">): string {
  const words = (app.display_name || app.name).match(/\S+/g);
  return words?.slice(0, 2).map(word => word[0].toUpperCase()).join("") || app.name.slice(0, 2).toUpperCase();
}

export function splitCapabilityMentionSegments(
  value: string,
  cliApps: CliAppInfo[],
  mcpPresets: McpPresetInfo[] = [],
  sessionMentions: SessionMention[] = [],
): CapabilityMentionSegment[] {
  if (!value) return [];
  if (!value.includes("@")) return [{ kind: "text", text: value }];

  // Later entries win, including session handles that shadow installed tools.
  const targets = new Map<string, (text: string) => CapabilityMentionSegment>();
  for (const preset of mcpPresets) {
    if (preset.installed && preset.configured) targets.set(preset.name.toLowerCase(), text => ({ kind: "mcp", text, preset }));
  }
  for (const app of cliApps) {
    if (app.installed) targets.set(app.name.toLowerCase(), text => ({ kind: "cli", text, app }));
  }
  for (const mention of sessionMentions) {
    targets.set(mention.name.toLowerCase(), text => ({ kind: "session", text, mention }));
  }
  if (!targets.size) return [{ kind: "text", text: value }];

  return splitInlineText<CapabilityMentionSegment>(value, /@([\p{L}\p{N}_-]+)/giu, match => {
    if (!isCapabilityMentionStart(value, match.index)) return;
    return targets.get(match[1].toLowerCase())?.(match[0]);
  });
}

type TokenProps<T> = {
  segment: T;
  variant: "composer" | "message";
  isHero?: boolean;
};

type Mention = Exclude<CapabilityMentionSegment, { kind: "text" }>;

export function CapabilityMentionToken({ segment, variant, isHero = false }: TokenProps<Mention>) {
  if (segment.kind === "attachment") {
    const Icon = segment.badge?.kind === "image" ? ImageLargeIcon : segment.badge?.kind === "video" ? VideoLargeIcon : FileTextLargeIcon;
    return <InlineTokenHighlight color={INLINE_TOKEN_HIGHLIGHT_COLOR} className="font-normal">
      {segment.badge && <Icon aria-hidden className="absolute start-0 top-1/2 size-[1em] -translate-y-1/2" />}
      {composerMentionLabel(segment)}
    </InlineTokenHighlight>;
  }
  if (segment.kind !== "session") {
    return <BrandedMentionToken key={segment.kind} segment={segment} variant={variant} isHero={isHero} />;
  }

  const { mention } = segment;
  const color = mention.id ? sessionHandleColor(mention.id) : INLINE_TOKEN_HIGHLIGHT_COLOR;
  const token = (
    <InlineTokenHighlight testId={`${variant}-session-mention-${mention.name}`}
      title={`Session: ${mention.title || mention.name}`} color={color}
      className={variant === "composer" ? "font-normal" : undefined}>
      {segment.text}
    </InlineTokenHighlight>
  );
  if (variant === "composer") return token;
  return (
    <a href={`#/chat/${encodeURIComponent(mention.session_key)}`}
      className="rounded-sm underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      style={{ textDecorationColor: color }}>
      {token}
    </a>
  );
}

// A heavier font weight would misalign the composer overlay with the textarea caret.
const COMPOSER_BRAND_NAME_CLASS = "[-webkit-text-stroke:0.4px_currentColor]";

type BrandedMention = Extract<Mention, { kind: "cli" | "mcp" }>;

function BrandedMentionToken({ segment, variant, isHero }: TokenProps<BrandedMention>) {
  const { t } = useTranslation();
  const { kind, text } = segment;
  const item = kind === "cli" ? segment.app : segment.preset;
  const displayName = item.display_name?.trim() || item.name;
  const message = variant === "message";
  const logoUrls = useMemo(() => logoFallbackUrls(item.logo_url), [item.logo_url]);
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(logoUrls);
  const prefix = `${variant}-${kind}-mention`;
  const title = t(kind === "cli" ? "thread.composer.mentions.cliTitle" : "thread.composer.mentions.mcpTitle", {
    name: message ? `${displayName} (${text})` : displayName,
  });

  return (
    <InlineTokenHighlight testId={`${prefix}-${item.name}`} title={title}
      className={message ? "inline-flex max-w-full items-baseline [overflow-wrap:anywhere]" : "font-normal"}>
      <span style={{ lineHeight: "inherit" }} className={cn(
        "relative", message ? "inline-block shrink-0" : "inline",
        logoUrl && "text-transparent", logoUrl && message && "mr-1 w-[1.1em]",
      )}>
        @
        {logoUrl && (
          <span data-testid={`${prefix}-logo-${item.name}`} className={cn(
            "absolute left-0 top-1/2 grid -translate-y-1/2 place-items-center overflow-hidden rounded-[0.25em]",
            message ? "h-[1.1em] w-[1.1em]" : isHero ? "h-[0.92em] w-[0.92em]" : "h-[0.9em] w-[0.9em]",
          )}>
            <img src={logoUrl} alt="" className="h-full w-full object-contain" decoding="async" loading="lazy"
              onLoad={onLogoLoad} onError={onLogoError} />
          </span>
        )}
      </span>
      <span className={message ? "min-w-0 font-semibold" : COMPOSER_BRAND_NAME_CLASS}>
        {message ? displayName : composerMentionLabel(segment).slice(1)}
      </span>
    </InlineTokenHighlight>
  );
}
