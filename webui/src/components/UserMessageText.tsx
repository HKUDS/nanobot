import { Fragment } from "react";

import {
  CapabilityMentionToken,
  splitCapabilityMentionSegments,
} from "@/components/CliAppMentionText";
import { SkillReferenceToken, withSkillReferences } from "@/components/SkillReferenceText";
import type { CliAppInfo, McpPresetInfo, SessionMention } from "@/lib/types";
import { splitRanges } from "@/lib/inline-attachments";

interface Props {
  text: string;
  cliApps: CliAppInfo[];
  mcpPresets: McpPresetInfo[];
  sessionMentions?: SessionMention[];
}

export function UserMessageText({ text, attachments = [], ...mentions }: Props & {
  attachments?: { label: string; name: string; target: string }[];
}) {
  if (!attachments.length) return <MentionedText text={text} {...mentions} />;
  const ranges = attachments.flatMap(({ label, name, target }) => {
    const matches = [];
    for (let start = text.indexOf(label); start >= 0; start = text.indexOf(label, start + label.length)) {
      matches.push({ start, end: start + label.length, name, label, target });
    }
    return matches;
  }).sort((a, b) => a.start - b.start);
  return splitRanges(text, ranges).map(({ text: part, ref }, i) => ref
    ? <button key={i} type="button" aria-label={ref.label} aria-controls={ref.target} title={ref.label}
        className="rounded-sm bg-muted/70 px-0.5 underline decoration-dotted underline-offset-2 focus-visible:outline"
        onClick={() => document.getElementById(ref.target)?.focus()}>{ref.name}</button>
    : <MentionedText key={i} text={part} {...mentions} />);
}

function MentionedText({ text, cliApps, mcpPresets, sessionMentions = [] }: Props) {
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
