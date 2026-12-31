import { Fragment } from "react";
import { OPEN_IMAGE_REFERENCE_EVENT } from "@/components/ImageGallery";
import { HoverHint } from "@/components/ui/hover-hint";
import { WebLink } from "@/components/WebLink";
import { userWebLinkRanges } from "@/lib/user-web-links";
import { CapabilityMentionToken, splitCapabilityMentionSegments } from "@/components/CliAppMentionText";
import { SkillReferenceToken, withSkillReferences } from "@/components/SkillReferenceText";
import type { CliAppInfo, McpPresetInfo, SessionMention } from "@/lib/types";
import { splitRanges, type SentAttachmentRange } from "@/lib/inline-attachments";

interface Props {
  text: string;
  cliApps: CliAppInfo[];
  mcpPresets: McpPresetInfo[];
  sessionMentions?: SessionMention[];
  attachments?: SentAttachmentRange[];
}

export function UserMessageText({ text, attachments = [], cliApps, mcpPresets, sessionMentions }: Props) {
  function tokens(value: string) {
    const mentions = splitCapabilityMentionSegments(value, cliApps, mcpPresets, sessionMentions);
    return withSkillReferences(mentions).map((segment, i) => {
      if (segment.kind === "text") return segment.text;
      if (segment.kind === "skill") {
        return <SkillReferenceToken key={`skill-${segment.name}-${i}`} name={segment.name}
          testId={`message-skill-reference-${segment.name.toLowerCase()}`} />;
      }
      return <CapabilityMentionToken key={`${segment.kind}-${i}`} segment={segment} variant="message" />;
    });
  }

  // Attachment labels take precedence over links; neither should be parsed for mentions.
  return splitRanges(text, attachments).map(({ text: part, ref }, i) => {
    if (ref) return (
      <HoverHint key={i} content={ref.label}>
        <button type="button" aria-label={ref.label} aria-controls={ref.target}
          className="select-text rounded-sm bg-muted/70 px-0.5 underline decoration-dotted underline-offset-2 focus-visible:outline"
          onClick={event => {
            const target = document.getElementById(ref.target);
            if (!target) return;
            const open = new CustomEvent(OPEN_IMAGE_REFERENCE_EVENT, {
              cancelable: true,
              detail: { opener: event.currentTarget },
            });
            if (target.dispatchEvent(open)) target.focus();
          }}>{ref.name}</button>
      </HoverHint>
    );
    return <Fragment key={i}>
      {splitRanges(part, userWebLinkRanges(part)).map(({ text, ref }) => ref
        ? <WebLink key={ref.start} href={text} className="text-content-link underline underline-offset-2 hover:text-content-link-hover">{text}</WebLink>
        : tokens(text))}
    </Fragment>;
  });
}
