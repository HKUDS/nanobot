import type { Ref } from "react";

import { CapabilityMentionToken } from "@/components/CliAppMentionText";
import { INLINE_REFERENCE_HIGHLIGHT_COLOR, InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import { SkillReferenceToken, type InlineReferenceSegment } from "@/components/SkillReferenceText";
import { SlashCommandText } from "@/components/SlashCommandText";
import { cn } from "@/lib/utils";

export function ComposerInlineReferenceOverlay({
  overlayRef,
  segments,
  slashCommand,
  isUserShell,
  isHero,
  isComposing,
  className,
  ghostRange,
}: {
  overlayRef: Ref<HTMLDivElement>;
  segments: InlineReferenceSegment[];
  slashCommand: string | null;
  isUserShell: boolean;
  isHero: boolean;
  isComposing: boolean;
  className: string;
  ghostRange?: { start: number; end: number } | null;
}) {
  let offset = 0;
  const occurrences = new Map<string, number>();
  return (
    <div
      ref={overlayRef}
      aria-hidden
      className={cn(
        className,
        "composer-inline-overlay pointer-events-none absolute inset-0 z-0 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words text-foreground",
        // Native IME selection backgrounds can be opaque and cover the mirrored glyphs.
        isComposing && "z-20",
      )}
    >
      {segments.map((segment, index) => {
        const start = offset;
        offset += segment.text.length;
        if (segment.kind === "text") {
          const bangPrefix = isUserShell && index === 0 ? /^(\s*)!/.exec(segment.text) : null;
          const slashPrefix = start === 0 && slashCommand ? /^(\s*)(\/\S+)/.exec(segment.text) : null;
          return <span key={`text-${index}`}>{bangPrefix ? <>
            {bangPrefix[1]}
            <InlineTokenHighlight testId="composer-shell-prefix" className="font-normal" color={INLINE_REFERENCE_HIGHLIGHT_COLOR}>
              <span className="opacity-90">!</span>
            </InlineTokenHighlight>
            {segment.text.slice(bangPrefix[0].length)}
          </> : slashPrefix ? <>
            {slashPrefix[1]}
            <SlashCommandText command={slashPrefix[2]} testId="composer-slash-command" />
            {segment.text.slice(slashPrefix[0].length)}
          </> : segment.text}</span>;
        }
        if (segment.kind === "skill") {
          return <SkillReferenceToken
            key={`skill-${segment.name}-${index}`}
            name={segment.name}
            testId={`composer-skill-reference-${segment.name.toLowerCase()}`}
          />;
        }
        const isGhost = ghostRange?.start === start && ghostRange.end === offset;
        const identity = `${segment.kind}-${segment.kind === "attachment" ? segment.text : segment.kind === "cli"
          ? segment.app.name : segment.kind === "mcp" ? segment.preset.name : segment.mention.session_key}`;
        const occurrence = occurrences.get(identity) ?? 0;
        occurrences.set(identity, occurrence + 1);
        return (
          <span
            key={`${identity}-${occurrence}`}
            data-testid={isGhost ? "composer-session-drag-preview" : undefined}
            className={cn(isGhost && "opacity-45 transition-opacity duration-100")}
          >
            <CapabilityMentionToken
              segment={segment}
              variant="composer"
              isHero={isHero}
            />
          </span>
        );
      })}
      {segments.at(-1)?.text.endsWith("\n") ? "\u200b" : null}
    </div>
  );
}
