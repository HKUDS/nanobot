import { useCallback, useEffect, useLayoutEffect, useMemo } from "react";

import { capabilityInitials, splitCapabilityMentionSegments } from "@/components/CliAppMentionText";
import type { AttachedImage } from "@/hooks/useAttachedImages";
import { isCapabilityMentionStart, type CapabilityMentionSegment } from "@/lib/composer-mention-text";
import { boundAnchors, replaceRange, splitRanges, type AnchoredDraft } from "@/lib/inline-attachments";
import { hasDraggedSession, readDraggedSession } from "@/lib/session-drag";
import type {
  ChatSummary, CliAppInfo, McpPresetInfo, OutboundCliAppMention, OutboundMcpPresetMention, SessionMention,
} from "@/lib/types";
import type { AgentProfile } from "@/lib/endpoints/agents";
import type { MentionCandidate } from "./ComposerPalette";
import type { ComposerPaletteSearch } from "./useComposerPalette";
import { readyImagesToQueuedImages } from "./useQueuedPrompt";

interface CliAppMentionQuery {
  query: string;
  start: number;
  end: number;
  atStart: boolean;
}

export function mentionInsertion(draft: AnchoredDraft, name: string, start: number, end: number) {
  const { value } = draft;
  const from = Math.min(Math.max(start, 0), value.length);
  const to = Math.min(Math.max(end, from), value.length);
  const leadingSpace = isCapabilityMentionStart(value, from) ? "" : " ";
  const trailingSpace = /\s/.test(value.charAt(to)) ? "" : " ";
  const tokenStart = from + leadingSpace.length;
  return {
    ...replaceRange(draft, { start: from, end: to }, `${leadingSpace}@${name}${trailingSpace}`),
    tokenStart, tokenEnd: tokenStart + name.length + 1,
  };
}

function sessionMentionOptions(sessions: readonly ChatSummary[]): SessionMention[] {
  return sessions.flatMap((session) => {
    if (!session.handle) return [];
    return [{
      id: session.handle.id,
      name: session.handle.name,
      session_key: session.key,
      title: session.title?.trim() || session.preview.trim(),
    }];
  });
}

export function cliAppMentionPayload(app: CliAppInfo): OutboundCliAppMention {
  return {
    name: app.name,
    display_name: app.display_name,
    category: app.category,
    entry_point: app.entry_point,
    logo_url: app.logo_url ?? null,
    brand_color: app.brand_color ?? null,
  };
}

export function mcpPresetMentionPayload(preset: McpPresetInfo): OutboundMcpPresetMention {
  return {
    name: preset.name,
    display_name: preset.display_name,
    category: preset.category,
    transport: preset.transport,
    status: preset.status,
    configured: preset.configured,
    logo_url: preset.logo_url ?? null,
    brand_color: preset.brand_color ?? null,
  };
}

export function useComposerMentionQuery(
  { value, cursorPosition, interactionDisabled, isUserShell }: ComposerPaletteSearch,
  cliAppMenuDismissed: boolean,
  onMentionSearch?: (atStart: boolean) => void,
) {
  const cliAppMention = useMemo<CliAppMentionQuery | null>(() => {
    if (interactionDisabled || isUserShell || cliAppMenuDismissed) return null;
    const caret = Math.min(Math.max(cursorPosition, 0), value.length);
    const beforeCaret = value.slice(0, caret);
    const startMatch = /^(\s*)@(\[?[^\s@[\]]*)$/u.exec(beforeCaret);
    if (startMatch) {
      return {
        query: startMatch[2].toLowerCase(),
        start: startMatch[1].length,
        end: caret,
        atStart: true,
      };
    }
    const match = /@([\p{L}\p{N}_-]*)$/iu.exec(beforeCaret);
    if (!match || !isCapabilityMentionStart(value, match.index)) return null;
    const query = match[1].toLowerCase();
    return {
      query,
      start: match.index,
      end: caret,
      atStart: false,
    };
  }, [cliAppMenuDismissed, cursorPosition, interactionDisabled, isUserShell, value]);

  const start = cliAppMention?.start;
  const atStart = cliAppMention?.atStart;
  useEffect(() => {
    if (start !== undefined) onMentionSearch?.(Boolean(atStart));
  }, [atStart, start, onMentionSearch]);
  return cliAppMention;
}

interface MentionSources {
  cliApps: CliAppInfo[];
  mcpPresets: McpPresetInfo[];
  sessions: readonly ChatSummary[];
  boundSessionMentions: SessionMention[];
}

export function useComposerMentionSegments(
  { value, anchors }: AnchoredDraft,
  images: AttachedImage[],
  isUserShell: boolean,
  { cliApps, mcpPresets, sessions, boundSessionMentions }: MentionSources,
) {
  const availableSessionMentions = useMemo(
    () => sessionMentionOptions(sessions),
    [sessions],
  );
  const sessionMentionCatalog = useMemo(
    () => [...availableSessionMentions, ...boundSessionMentions],
    [availableSessionMentions, boundSessionMentions],
  );
  const anchored = useMemo(() => anchors.length ? boundAnchors(value, anchors, readyImagesToQueuedImages(images)) : [], [value, anchors, images]);
  const mentionSegments = useMemo<CapabilityMentionSegment[]>(
    () => isUserShell ? [{ kind: "text", text: value }]
      : splitRanges(value, anchored).flatMap<CapabilityMentionSegment>(({ text, ref }) => ref
        ? [{ kind: "attachment", text }]
        : splitCapabilityMentionSegments(text, cliApps, mcpPresets, sessionMentionCatalog)),
    [anchored, cliApps, isUserShell, mcpPresets, sessionMentionCatalog, value],
  );
  return { anchored, mentionSegments, sessionMentionCatalog, availableSessionMentions };
}

export function useBoundSessionMentions(
  mentionSegments: CapabilityMentionSegment[],
  boundSessionMentions: SessionMention[],
  setBoundSessionMentions: (mentions: SessionMention[]) => void,
) {
  const activeSessionMentions = useMemo(() => {
    const seen = new Set<string>();
    return mentionSegments.flatMap((segment) => {
      if (segment.kind !== "session" || seen.has(segment.mention.session_key)) return [];
      seen.add(segment.mention.session_key);
      return [segment.mention];
    });
  }, [mentionSegments]);
  useLayoutEffect(() => {
    if (activeSessionMentions.length !== boundSessionMentions.length
      || activeSessionMentions.some((mention, index) => mention !== boundSessionMentions[index])) {
      setBoundSessionMentions(activeSessionMentions);
    }
  }, [activeSessionMentions, boundSessionMentions]);
  return activeSessionMentions;
}

export function useComposerMentionCandidates(
  cliAppMention: CliAppMentionQuery | null,
  { cliApps, mcpPresets, agents }: Pick<MentionSources, "cliApps" | "mcpPresets"> & {
    agents: Pick<AgentProfile, "name" | "description">[];
  },
  { availableSessionMentions, sessionMentionCatalog, activeSessionMentions }: {
    availableSessionMentions: SessionMention[];
    sessionMentionCatalog: SessionMention[];
    activeSessionMentions: SessionMention[];
  },
) {
  const insertableSessionMentions = useMemo(() => availableSessionMentions.filter((mention) => {
    const bound = activeSessionMentions.find(
      (active) => active.name.toLowerCase() === mention.name.toLowerCase(),
    );
    return !bound || bound.session_key === mention.session_key;
  }), [activeSessionMentions, availableSessionMentions]);
  const filteredMentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!cliAppMention) return [];
    const sessionCandidates: MentionCandidate[] = insertableSessionMentions
      .filter((mention) => [
        mention.name,
        mention.title,
      ].join(" ").toLowerCase().includes(cliAppMention.query))
      .map((mention) => ({
        kind: "session",
        name: mention.name,
        displayName: mention.title || mention.name,
        mention,
      }));
    const sessionNames = new Set(
      sessionMentionCatalog.map((mention) => mention.name.toLowerCase()),
    );
    const cliCandidates: MentionCandidate[] = cliApps
      .filter((app) => app.installed)
      .filter((app) => !sessionNames.has(app.name.toLowerCase()))
      .filter((app) => {
        const haystack = [
          app.name,
          app.display_name,
          app.category,
          app.description,
          app.entry_point,
        ].join(" ").toLowerCase();
        return haystack.includes(cliAppMention.query);
      })
      .map((app) => ({
        kind: "cli",
        name: app.name,
        displayName: app.display_name,
        brandColor: app.brand_color ?? null,
        logoUrl: app.logo_url ?? null,
        initials: capabilityInitials(app),
      }));
    const mcpCandidates: MentionCandidate[] = mcpPresets
      .filter((preset) => preset.installed && preset.configured)
      .filter((preset) => !sessionNames.has(preset.name.toLowerCase()))
      .filter((preset) => {
        const haystack = [
          preset.name,
          preset.display_name,
          preset.category,
          preset.description,
          preset.transport,
        ].join(" ").toLowerCase();
        return haystack.includes(cliAppMention.query);
      })
      .map((preset) => ({
        kind: "mcp",
        name: preset.name,
        displayName: preset.display_name,
        brandColor: preset.brand_color ?? null,
        logoUrl: preset.logo_url ?? null,
        initials: capabilityInitials(preset),
      }));
    // The current and archived chats may have handles absent from the local catalog.
    // Explicit syntax always dispatches to the agent, without binding a session mention.
    const agentCandidates: MentionCandidate[] = cliAppMention.atStart ? agents
      .filter(agent => `[${agent.name}] ${agent.description}`.toLowerCase().includes(cliAppMention.query))
      .map(agent => {
        const description = agent.description.trim();
        return {
          kind: "agent",
          name: `[${agent.name}]`,
          displayName: agent.name,
          ...(description ? { description } : {}),
        };
      }) : [];
    const groups = [
      { candidates: sessionCandidates, reserved: agentCandidates.length ? 2 : 4 },
      { candidates: agentCandidates, reserved: 2 },
      { candidates: cliCandidates, reserved: 2 },
      { candidates: mcpCandidates, reserved: 2 },
    ];
    let remaining = 8;
    const counts = groups.map(({ candidates, reserved }) => {
      const count = Math.min(candidates.length, reserved);
      remaining -= count;
      return count;
    });
    for (const index of groups.keys()) {
      const extra = Math.min(remaining, groups[index].candidates.length - counts[index]);
      counts[index] += extra;
      remaining -= extra;
    }
    return groups.flatMap(({ candidates }, index) => candidates.slice(0, counts[index]));
  }, [agents, cliAppMention, cliApps, insertableSessionMentions, mcpPresets, sessionMentionCatalog]);
  return { insertableSessionMentions, filteredMentionCandidates };
}

export function useActiveCapabilityMentions(mentionSegments: CapabilityMentionSegment[]) {
  const activeCliMentionApps = useMemo(() => {
    const seen = new Set<string>();
    return mentionSegments.flatMap((segment) => {
      if (segment.kind !== "cli" || seen.has(segment.app.name)) return [];
      seen.add(segment.app.name);
      return [segment.app];
    });
  }, [mentionSegments]);
  const activeMcpPresetMentions = useMemo(() => {
    const seen = new Set<string>();
    return mentionSegments.flatMap((segment) => {
      if (segment.kind !== "mcp" || seen.has(segment.preset.name)) return [];
      seen.add(segment.preset.name);
      return [segment.preset];
    });
  }, [mentionSegments]);
  return { activeCliMentionApps, activeMcpPresetMentions };
}

export interface SessionDragPreview {
  mention: SessionMention;
  start: number;
  end: number;
}

export function useComposerSessionDrop(
  sessionDragPreview: SessionDragPreview | null,
  setSessionDragPreview: React.Dispatch<React.SetStateAction<SessionDragPreview | null>>,
  insertableSessionMentions: SessionMention[],
  interactionDisabled: boolean,
  rawSelection: () => { start: number; end: number },
  insertMention: (name: string, start: number, end: number) => void,
) {
  const handleSessionDrop = useCallback((event: React.DragEvent) => {
    if (!hasDraggedSession(event.dataTransfer)) return false;
    event.preventDefault();
    const preview = sessionDragPreview;
    setSessionDragPreview(null);
    if (interactionDisabled) return true;
    const sessionKey = readDraggedSession(event.dataTransfer);
    const mention = insertableSessionMentions.find(
      (candidate) => candidate.session_key === (sessionKey ?? preview?.mention.session_key),
    );
    if (!mention) return true;
    const caret = preview?.start ?? rawSelection().start;
    insertMention(mention.name, caret, preview?.end ?? rawSelection().end);
    return true;
  }, [insertableSessionMentions, insertMention, interactionDisabled, rawSelection, sessionDragPreview]);

  const previewSessionDrop = useCallback((event: React.DragEvent) => {
    if (!hasDraggedSession(event.dataTransfer)) return false;
    if (interactionDisabled) {
      event.dataTransfer.dropEffect = "none";
      setSessionDragPreview(null);
      return true;
    }
    const sessionKey = readDraggedSession(event.dataTransfer);
    const mention = insertableSessionMentions.find(
      (candidate) => candidate.session_key === sessionKey,
    );
    if (!mention) {
      event.dataTransfer.dropEffect = "none";
      setSessionDragPreview(null);
      return true;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const { start, end } = rawSelection();
    setSessionDragPreview((current) => (
      current?.mention.session_key === mention.session_key
      && current.start === start
      && current.end === end
        ? current
        : { mention, start, end }
    ));
    return true;
  }, [insertableSessionMentions, interactionDisabled, rawSelection]);

  useEffect(() => {
    if (!sessionDragPreview) return;
    const clearPreview = () => setSessionDragPreview(null);
    document.addEventListener("dragend", clearPreview);
    return () => document.removeEventListener("dragend", clearPreview);
  }, [sessionDragPreview]);
  return { handleSessionDrop, previewSessionDrop };
}
