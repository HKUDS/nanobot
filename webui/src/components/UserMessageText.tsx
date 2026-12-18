import { Fragment } from "react";
import { OPEN_IMAGE_REFERENCE_EVENT } from "@/components/ImageGallery";
import { HoverHint } from "@/components/ui/hover-hint";
import { WebLink } from "@/components/WebLink";
import { userWebLinkRanges } from "@/lib/user-web-links";

import {
  CapabilityMentionToken,
  splitCapabilityMentionSegments,
} from "@/components/CliAppMentionText";
import { SkillReferenceToken, withSkillReferences } from "@/components/SkillReferenceText";
import type { CliAppInfo, McpPresetInfo, SessionMention } from "@/lib/types";
import { splitRanges, type SentAttachmentRange } from "@/lib/inline-attachments";

interface Props {
  text: string;
  cliApps: CliAppInfo[];
  mcpPresets: McpPresetInfo[];
  sessionMentions?: SessionMention[];
}

export function UserMessageText({ text, attachments = [], ...mentions }: Props & {
  attachments?: SentAttachmentRange[];
}) {
  if (!attachments.length) return <MentionedText text={text} {...mentions} />;
  return splitRanges(text, attachments).map(({ text: part, ref }, i) => ref
    ? <HoverHint key={i} content={ref.label}>
        <button type="button" aria-label={ref.label} aria-controls={ref.target}
          className="select-text rounded-sm bg-muted/70 px-0.5 underline decoration-dotted underline-offset-2 focus-visible:outline"
          onClick={(event) => {
            const target = document.getElementById(ref.target);
            if (!target) return;
            const openEvent = new CustomEvent(OPEN_IMAGE_REFERENCE_EVENT, {
              cancelable: true,
              detail: { opener: event.currentTarget },
            });
            if (target.dispatchEvent(openEvent)) {
              target.focus();
            }
          }}>{ref.name}</button>
      </HoverHint>
    : <MentionedText key={i} text={part} {...mentions} />);
}

function MentionedText({ text, ...mentions }: Props) {
  const links = userWebLinkRanges(text);
  if (!links.length) return <MentionTokens text={text} {...mentions} />;
  let cursor = 0;
  return <>{links.map(({ start, end }) => {
    const before = text.slice(cursor, start);
    const href = text.slice(start, end);
    cursor = end;
    return <Fragment key={start}>
      <MentionTokens text={before} {...mentions} />
      <WebLink href={href} className="text-content-link underline underline-offset-2 hover:text-content-link-hover">{href}</WebLink>
    </Fragment>;
  })}<MentionTokens text={text.slice(cursor)} {...mentions} /></>;
}

function MentionTokens({ text, cliApps, mcpPresets, sessionMentions = [] }: Props) {
  const segments = withSkillReferences(
    splitCapabilityMentionSegments(text, cliApps, mcpPresets, sessionMentions),
  );
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.kind === "text") {
          return <Fragment key={`text-${index}`}>{segment.text}</Fragment>;
        }
        if (segment.kind === "skill") return (
          <SkillReferenceToken
            key={`skill-${segment.name}-${index}`}
            name={segment.name}
            testId={`message-skill-reference-${segment.name.toLowerCase()}`}
          />
        );
        return (
          <CapabilityMentionToken
            key={`${segment.kind}-${index}`}
            segment={segment}
            variant="message"
          />
        );
      })}
    </>
  );
}
