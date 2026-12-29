import { useEffect, useLayoutEffect, useMemo, useState, type DragEvent } from "react";
import { capabilityInitials, splitCapabilityMentionSegments } from "@/components/CliAppMentionText";
import { withSkillReferences } from "@/components/SkillReferenceText";
import type { AttachedImage } from "@/hooks/useAttachedImages";
import type { useClipboardAndDrop } from "@/hooks/useClipboardAndDrop";
import { isCapabilityMentionStart, type CapabilityMentionSegment } from "@/lib/composer-mention-text";
import { boundAnchors, replaceRange, splitRanges, type AnchoredDraft } from "@/lib/inline-attachments";
import { hasDraggedSession, readDraggedSession } from "@/lib/session-drag";
import type { ChatSummary, CliAppInfo, McpPresetInfo, SessionMention } from "@/lib/types";
import type { MentionCandidate } from "./ComposerPalette";
import { readyImagesToQueuedImages } from "./useQueuedPrompt";

type Range = { start: number; end: number };
type Capability = CliAppInfo | McpPresetInfo;

export function mentionInsertion(draft: AnchoredDraft, name: string, { start, end }: Range) {
  const { value } = draft;
  const from = Math.min(Math.max(start, 0), value.length);
  const to = Math.min(Math.max(end, from), value.length);
  const leadingSpace = isCapabilityMentionStart(value, from) ? "" : " ";
  const trailingSpace = /\s/.test(value.charAt(to)) ? "" : " ";
  const tokenStart = from + leadingSpace.length;
  return {
    ...replaceRange(draft, { start: from, end: to }, `${leadingSpace}@${name}${trailingSpace}`),
    ghostRange: { start: tokenStart, end: tokenStart + name.length + 1 },
  };
}

function capabilityPayload({ name, display_name, category, logo_url, brand_color }: Capability) {
  return { name, display_name, category, logo_url: logo_url ?? null, brand_color: brand_color ?? null };
}

function activeMentions(segments: CapabilityMentionSegment[]) {
  const sessions = new Map<string, SessionMention>();
  const apps = new Map<string, CliAppInfo>();
  const presets = new Map<string, McpPresetInfo>();
  for (const segment of segments) {
    if (segment.kind === "session" && !sessions.has(segment.mention.session_key)) sessions.set(segment.mention.session_key, segment.mention);
    if (segment.kind === "cli" && !apps.has(segment.app.name)) apps.set(segment.app.name, segment.app);
    if (segment.kind === "mcp" && !presets.has(segment.preset.name)) presets.set(segment.preset.name, segment.preset);
  }
  return {
    sessionMentions: [...sessions.values()],
    ...(apps.size ? { cliApps: Array.from(apps.values(), app => ({ ...capabilityPayload(app), entry_point: app.entry_point })) } : {}),
    ...(presets.size ? { mcpPresets: Array.from(presets.values(), preset => ({
      ...capabilityPayload(preset), transport: preset.transport, status: preset.status, configured: preset.configured,
    })) } : {}),
  };
}

const MAX_MENTION_CANDIDATES = 8;

interface MentionCandidateResult {
  items: MentionCandidate[];
  truncatedCount: number;
}

function candidates(query: string, sessions: SessionMention[], catalog: SessionMention[], apps: CliAppInfo[], presets: McpPresetInfo[]): MentionCandidateResult {
  const reserved = new Set(catalog.map(mention => mention.name.toLowerCase()));
  function capability(item: Capability, kind: "cli" | "mcp", detail: string): MentionCandidate[] {
    if (!item.installed || reserved.has(item.name.toLowerCase())) return [];
    const text = [item.name, item.display_name, item.category, item.description, detail].join(" ");
    if (!text.toLowerCase().includes(query)) return [];
    return [{
      kind, name: item.name, displayName: item.display_name,
      brandColor: item.brand_color ?? null, logoUrl: item.logo_url ?? null, initials: capabilityInitials(item),
    }];
  }
  const groups: MentionCandidate[][] = [
    sessions.filter(item => [item.name, item.title].join(" ").toLowerCase().includes(query))
      .map(mention => ({ kind: "session", name: mention.name, displayName: mention.title || mention.name, mention })),
    apps.flatMap(app => capability(app, "cli", app.entry_point)),
    presets.flatMap(preset => preset.configured ? capability(preset, "mcp", preset.transport) : []),
  ];
  const total = groups.reduce((sum, group) => sum + group.length, 0);
  // Reserve slots per source, then redistribute unused slots in display order.
  const counts = groups.map((group, i) => Math.min(group.length, i === 0 ? 4 : 2));
  let spare = MAX_MENTION_CANDIDATES - counts.reduce((sum, count) => sum + count, 0);
  const items = groups.flatMap((group, i) => {
    const extra = Math.min(spare, group.length - counts[i]);
    spare -= extra;
    return group.slice(0, counts[i] + extra);
  });
  return { items, truncatedCount: Math.max(0, total - items.length) };
}

export interface MentionSources {
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  sessions?: readonly ChatSummary[];
}

const empty: never[] = [];

export function useComposerMentions(
  { value, anchors }: AnchoredDraft, images: AttachedImage[], isUserShell: boolean,
  { cliApps = empty, mcpPresets = empty, sessions = empty }: MentionSources, initial?: SessionMention[], query?: string,
) {
  const [bound, setBound] = useState<SessionMention[]>(initial ?? []);
  const available = useMemo(() => sessions.flatMap(session => session.handle ? [{
    id: session.handle.id, name: session.handle.name, session_key: session.key,
    title: session.title?.trim() || session.preview.trim(),
  }] : []), [sessions]);
  const catalog = useMemo(() => [...available, ...bound], [available, bound]);
  const anchored = useMemo(() => anchors.length ? boundAnchors(value, anchors, readyImagesToQueuedImages(images)) : [], [value, anchors, images]);
  const segments = useMemo<CapabilityMentionSegment[]>(
    () => isUserShell ? [{ kind: "text", text: value }]
      : splitRanges(value, anchored).flatMap<CapabilityMentionSegment>(({ text, ref }) => ref
        ? [{ kind: "attachment", text, badge: "uploadId" in ref ? { kind: images[ref.index].kind, number: ref.number } : undefined }]
        : splitCapabilityMentionSegments(text, cliApps, mcpPresets, catalog)),
    [anchored, cliApps, images, isUserShell, mcpPresets, catalog, value],
  );
  const payload = useMemo(() => activeMentions(segments), [segments]);
  const active = payload.sessionMentions;
  useLayoutEffect(() => {
    if (active.length !== bound.length || active.some((item, index) => item !== bound[index])) setBound(active);
  }, [active, bound]);
  const insertable = useMemo(() => available.filter(mention => {
    const match = active.find(item => item.name.toLowerCase() === mention.name.toLowerCase());
    return !match || match.session_key === mention.session_key;
  }), [active, available]);
  const candidateResult = useMemo<MentionCandidateResult>(
    () => query === undefined ? { items: empty, truncatedCount: 0 } : candidates(query, insertable, catalog, cliApps, mcpPresets),
    [query, insertable, catalog, cliApps, mcpPresets],
  );
  return {
    anchored, segments, catalog, payload, insertable,
    options: candidateResult.items,
    truncatedCount: candidateResult.truncatedCount,
    setBound, cliApps, mcpPresets, isUserShell,
  };
}

export function useComposerSessionDrop(
  draft: AnchoredDraft, { cliApps, mcpPresets, isUserShell, catalog, insertable }: ReturnType<typeof useComposerMentions>,
  { segments: display, rawSelection }: { segments: CapabilityMentionSegment[]; rawSelection: () => Range },
  disabled: boolean, clipboard: ReturnType<typeof useClipboardAndDrop>, insert: (name: string, range: Range) => void,
) {
  const [preview, setPreview] = useState<(Range & { mention: SessionMention }) | null>(null);
  useEffect(() => {
    if (!preview) return;
    const clear = () => setPreview(null);
    document.addEventListener("dragend", clear);
    return () => document.removeEventListener("dragend", clear);
  }, [preview]);

  function drag(event: DragEvent, fallback: (event: DragEvent) => void, drop = false) {
    const transfer = event.dataTransfer;
    if (!hasDraggedSession(transfer)) return fallback(event);
    const key = readDraggedSession(transfer) ?? (drop ? preview?.mention.session_key : undefined);
    const mention = !disabled && insertable.find(item => item.session_key === key);
    if (drop) {
      event.preventDefault();
      setPreview(null);
      if (mention) insert(mention.name, preview ?? rawSelection());
    } else if (!mention) {
      transfer.dropEffect = "none";
      setPreview(null);
    } else {
      event.preventDefault();
      transfer.dropEffect = "copy";
      const { start, end } = rawSelection();
      setPreview(current => current?.mention.session_key === mention.session_key && current.start === start && current.end === end
        ? current : { mention, start, end });
    }
  }

  const insertion = preview && mentionInsertion(draft, preview.mention.name, preview);
  const segments = useMemo(() => {
    const source = insertion ? splitCapabilityMentionSegments(insertion.value, cliApps, mcpPresets, catalog) : display;
    return isUserShell ? source : withSkillReferences(source);
  }, [insertion?.value, cliApps, mcpPresets, catalog, display, isUserShell]);
  return {
    insertion, segments,
    handlers: {
      onDragEnter: (event: DragEvent) => drag(event, clipboard.onDragEnter),
      onDragOver: (event: DragEvent) => drag(event, clipboard.onDragOver),
      onDrop: (event: DragEvent) => drag(event, clipboard.onDrop, true),
      onDragLeave(event: DragEvent) {
        if (!hasDraggedSession(event.dataTransfer)) return clipboard.onDragLeave(event);
        const target = event.relatedTarget;
        if (!(target instanceof Node) || !event.currentTarget.contains(target)) setPreview(null);
      },
    },
  };
}
