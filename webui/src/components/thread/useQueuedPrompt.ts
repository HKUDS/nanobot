import { useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { isLocalAttachment } from "../../../../packages/client-events/attachments";
import { WaitingPromptStore, restorePrompt, pausePrompt, type WaitingPrompt, type WaitingRun } from "../../../../packages/client-core/waiting-prompt";
import { attachmentCaption, readAnchors, type AttachmentAnchor } from "@/lib/inline-attachments";
import type { AttachedImage, RestoredReadyImage } from "@/hooks/useAttachedImages";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import { isDraftQuotes, mergeDraftQuotes, quoteText, type DraftQuotes } from "@/lib/composer-draft";
import { isSessionKey } from "@/lib/session-identity";
import type {
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  SessionMention,
} from "@/lib/types";
import { QueuedGuidanceContext, type QueuedGuidance } from "@/lib/queued-guidance-presence";

const EMPTY_COMPLETED_TURN_IDS: readonly string[] = [];
const QUEUED_PROMPTS_LIMIT = 20;

type QueuedPromptImage = RestoredReadyImage;

export interface QueuedPromptContent {
  text: string;
  anchors?: AttachmentAnchor[];
  images?: QueuedPromptImage[];
  quotedContext?: DraftQuotes;
  sessionMentions?: SessionMention[];
  cliApps?: OutboundCliAppMention[];
  mcpPresets?: OutboundMcpPresetMention[];
}

interface QueuedPrompt extends QueuedPromptContent, WaitingPrompt {
  id: string;
}

let pageIds = new WeakMap<QueuedGuidance, string>();

function pageId(owner: QueuedGuidance): string {
  const current = pageIds.get(owner);
  if (current) return current;
  const id = crypto.randomUUID();
  pageIds.set(owner, id);
  return id;
}

function mergeQueuedPrompt(first: QueuedPrompt, next: QueuedPrompt): QueuedPrompt {
  const prompts = [first, next];
  const mentions = new Map<string, SessionMention>();
  const cliApps = new Map<string, OutboundCliAppMention>();
  const mcpPresets = new Map<string, OutboundMcpPresetMention>();
  for (const prompt of prompts) {
    for (const mention of prompt.sessionMentions ?? []) {
      if (!mentions.has(mention.session_key)) mentions.set(mention.session_key, mention);
    }
    for (const app of prompt.cliApps ?? []) {
      if (!cliApps.has(app.name)) cliApps.set(app.name, app);
    }
    for (const preset of prompt.mcpPresets ?? []) {
      if (!mcpPresets.has(preset.name)) mcpPresets.set(preset.name, preset);
    }
  }
  const shift = first.text ? first.text.length + 1 : 0;
  const anchors = [...(first.anchors ?? []), ...(next.anchors ?? []).map(r => ({ ...r, start: r.start + shift, end: r.end + shift }))];
  const images = prompts.flatMap(prompt => prompt.images ?? []).filter((image, i, all) =>
    !image.local || all.findIndex(other => other.local?.path === image.local!.path) === i);
  const mergedCliApps = [...cliApps.values()];
  const mergedMcpPresets = [...mcpPresets.values()];
  return {
    id: first.id,
    text: prompts.map((prompt) => prompt.text).filter(Boolean).join("\n"),
    ...(anchors.length ? { anchors } : {}),
    images,
    quotedContext: mergeDraftQuotes(first.quotedContext ?? null, next.quotedContext ?? null),
    sessionMentions: [...mentions.values()],
    ...(mergedCliApps.length > 0 ? { cliApps: mergedCliApps } : {}),
    ...(mergedMcpPresets.length > 0 ? { mcpPresets: mergedMcpPresets } : {}),
    autoAfterTurnId: first.autoAfterTurnId,
    autoPaused: prompts.some((prompt) => prompt.autoPaused),
    autoSendPageId: first.autoSendPageId,
  };
}

function normalizeQueuedSessionMentions(value: unknown): SessionMention[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Partial<SessionMention>;
    const name = typeof candidate.name === "string" ? candidate.name.trim().slice(0, 80) : "";
    const sessionKey = candidate.session_key;
    if (
      !name
      || typeof sessionKey !== "string" || !isSessionKey(sessionKey) || sessionKey.length > 512
      || !/^[\p{L}\p{N}_-]+$/u.test(name)
    ) return [];
    return [{
      ...(typeof candidate.id === "string" && /^handle_[a-f0-9]{32}$/i.test(candidate.id)
        ? { id: candidate.id }
        : {}),
      name,
      session_key: sessionKey,
      title: typeof candidate.title === "string" ? candidate.title.trim().slice(0, 160) : "",
    }];
  });
}

function normalizeQueuedCliApps(value: unknown): OutboundCliAppMention[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item): OutboundCliAppMention[] => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Partial<OutboundCliAppMention>;
    const name = typeof candidate.name === "string" ? candidate.name.trim().slice(0, 80) : "";
    if (!name || seen.has(name)) return [];
    seen.add(name);
    return [{
      name,
      ...(typeof candidate.display_name === "string" ? { display_name: candidate.display_name.trim().slice(0, 160) } : {}),
      ...(typeof candidate.category === "string" ? { category: candidate.category.trim().slice(0, 80) } : {}),
      ...(typeof candidate.entry_point === "string" ? { entry_point: candidate.entry_point.trim().slice(0, 160) } : {}),
      ...(candidate.logo_url === null || typeof candidate.logo_url === "string" ? { logo_url: candidate.logo_url } : {}),
      ...(candidate.brand_color === null || typeof candidate.brand_color === "string" ? { brand_color: candidate.brand_color } : {}),
    }];
  });
}

function normalizeQueuedMcpPresets(value: unknown): OutboundMcpPresetMention[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item): OutboundMcpPresetMention[] => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Partial<OutboundMcpPresetMention>;
    const name = typeof candidate.name === "string" ? candidate.name.trim().slice(0, 80) : "";
    if (!name || seen.has(name)) return [];
    seen.add(name);
    return [{
      name,
      ...(typeof candidate.display_name === "string" ? { display_name: candidate.display_name.trim().slice(0, 160) } : {}),
      ...(typeof candidate.category === "string" ? { category: candidate.category.trim().slice(0, 80) } : {}),
      ...(typeof candidate.transport === "string" ? { transport: candidate.transport.trim().slice(0, 80) } : {}),
      ...(typeof candidate.status === "string" ? { status: candidate.status.trim().slice(0, 80) } : {}),
      ...(typeof candidate.configured === "boolean" ? { configured: candidate.configured } : {}),
      ...(candidate.logo_url === null || typeof candidate.logo_url === "string" ? { logo_url: candidate.logo_url } : {}),
      ...(candidate.brand_color === null || typeof candidate.brand_color === "string" ? { brand_color: candidate.brand_color } : {}),
    }];
  });
}

function normalizeQueuedPrompt(item: unknown, index: number): QueuedPrompt | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Partial<QueuedPrompt>;
  if (typeof record.text !== "string") return null;
  const anchors = readAnchors(record.anchors);
  const text = anchors.length ? record.text : record.text.trim();
  const images = Array.isArray(record.images)
    ? record.images.flatMap((image): QueuedPromptImage[] => {
        if (!image || typeof image !== "object") return [];
        const candidate = image as Partial<QueuedPromptImage>;
        if (isLocalAttachment(candidate.local)) {
          return [{ local: candidate.local, kind: candidate.local.kind, name: candidate.local.name }];
        }
        if (typeof candidate.dataUrl !== "string" || !candidate.dataUrl.startsWith("data:")) {
          return [];
        }
        const kind = candidate.kind === "file" || candidate.kind === "image" || candidate.kind === "video"
          ? candidate.kind
          : candidate.dataUrl.startsWith("data:image/")
            ? "image"
            : "file";
        return [{
          dataUrl: candidate.dataUrl,
          kind,
          ...(typeof candidate.name === "string" && candidate.name.trim()
            ? { name: candidate.name.trim() }
            : {}),
        }];
      })
    : [];
  const quotedContext = isDraftQuotes(record.quotedContext) ? record.quotedContext : null;
  const sessionMentions = normalizeQueuedSessionMentions(record.sessionMentions);
  const cliApps = normalizeQueuedCliApps(record.cliApps);
  const mcpPresets = normalizeQueuedMcpPresets(record.mcpPresets);
  if (!text && images.length === 0) return null;
  const id = typeof record.id === "string" && record.id.trim()
    ? record.id
    : `queued-prompt-restored-${index}`;
  const prompt: QueuedPrompt = {
    id,
    text,
    ...(anchors.length ? { anchors } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(quotedContext ? { quotedContext } : {}),
    ...(sessionMentions.length > 0 ? { sessionMentions } : {}),
    ...(cliApps.length > 0 ? { cliApps } : {}),
    ...(mcpPresets.length > 0 ? { mcpPresets } : {}),
    ...(typeof record.autoAfterTurnId === "string" && record.autoAfterTurnId.trim()
      ? { autoAfterTurnId: record.autoAfterTurnId.trim() }
      : {}),
    ...(record.autoPaused === true ? { autoPaused: true } : {}),
    ...(typeof record.autoSendPageId === "string" ? { autoSendPageId: record.autoSendPageId } : {}),
  };
  return prompt;
}

function readQueuedPrompt(storageKey: string, owner: QueuedGuidance): QueuedPrompt | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return null;
    return parsed.slice(0, QUEUED_PROMPTS_LIMIT)
      .map((item, index) => normalizeQueuedPrompt(item, index))
      .filter((item): item is QueuedPrompt => item != null)
      .map((item) => restorePrompt(item, pageId(owner)))
      .reduce<QueuedPrompt | null>((pending, prompt) => (
        pending ? mergeQueuedPrompt(pending, prompt) : prompt
      ), null);
  } catch {
    return null;
  }
}

function storeQueuedPrompt(storageKey: string, prompt: QueuedPrompt | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!prompt) {
      window.localStorage.removeItem(storageKey);
      return;
    }
    // Retain the v1 array shape so existing queued drafts remain readable.
    window.localStorage.setItem(storageKey, JSON.stringify([prompt]));
  } catch {
    // localStorage persistence is a convenience; the in-memory draft still works.
  }
}

// Delivery can outlive the composer while attachments upload. Only mounted or
// sending topics need a live store. The browser owns persistence and page expiry.
const queuedPromptStores = new Map<string, { owner: QueuedGuidance; store: WaitingPromptStore<QueuedPrompt> }>();

function queuedPromptStoreFor(
  storageKey: string | null,
  temporaryChatId: string | undefined,
  owner: QueuedGuidance,
): WaitingPromptStore<QueuedPrompt> {
  const cleanTempId = !storageKey ? temporaryChatId?.trim() || undefined : undefined;
  const memoryKey = storageKey ?? (cleanTempId ? `temporary:${cleanTempId}` : null);
  const current = memoryKey ? queuedPromptStores.get(memoryKey) : undefined;
  if (current?.owner === owner) return current.store;
  const store: WaitingPromptStore<QueuedPrompt> = new WaitingPromptStore<QueuedPrompt>(
    storageKey ? readQueuedPrompt(storageKey, owner) : null,
    {
      persistent: !!storageKey,
      retainInMemory: !!cleanTempId,
      pageId: () => pageId(owner),
      retired: () => owner.retired,
      persist: (prompt, previous) => {
        if (storageKey) {
          storeQueuedPrompt(storageKey, prompt);
          if (!!previous !== !!prompt) owner.publishStored(storageKey, !!prompt);
        } else if (cleanTempId && !!previous !== !!prompt) {
          owner.publishTemporary(cleanTempId, !!prompt);
        }
      },
      retain: () => { if (memoryKey && !owner.retired) queuedPromptStores.set(memoryKey, { owner, store }); },
      release: () => { if (memoryKey && queuedPromptStores.get(memoryKey)?.store === store) queuedPromptStores.delete(memoryKey); },
    },
  );
  if (memoryKey && !owner.retired) queuedPromptStores.set(memoryKey, { owner, store });
  return store;
}

function expireQueuedPromptAuthorization(): void {
  pageIds = new WeakMap();
  for (const { store } of queuedPromptStores.values()) store.pause();
}

// Saved content survives a page's lifetime; permission to execute it does not.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", expireQueuedPromptAuthorization);
  document.addEventListener("freeze", expireQueuedPromptAuthorization);
}

export function queuedUploadBytes(image: QueuedPromptImage): number {
  if (image.local) return 0;
  const dataUrl = image.dataUrl ?? "";
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor(base64.length * 3 / 4) - padding;
}

export function readyImagesToQueuedImages(
  images: AttachedImage[],
): QueuedPromptImage[] {
  return images.map((img) => ({
    dataUrl: img.dataUrl,
    local: img.local,
    kind: img.kind,
    name: img.file.name,
  }));
}

export function queuedImagesToSendImages(images?: QueuedPromptImage[]): SendAttachment[] | undefined {
  if (!images?.length) return undefined;
  return images.flatMap((img): SendAttachment[] => {
    if (img.local) return [{
      media: { path: img.local.path, name: img.local.name },
      preview: { kind: img.local.kind, url: img.local.url, name: img.local.name },
    }];
    if (!img.dataUrl) return [];
    return [{
      media: { data_url: img.dataUrl, ...(img.name ? { name: img.name } : {}) },
      preview: {
        kind: img.kind ?? (img.dataUrl.startsWith("data:image/") ? "image" : img.dataUrl.startsWith("data:video/") ? "video" : "file"),
        url: img.dataUrl, ...(img.name ? { name: img.name } : {}),
      },
    }];
  });
}

interface QueuedPromptDelivery {
  disabled: boolean;
  onSend: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
  ) => boolean | void | Promise<boolean | void>;
  validate: (prompt: QueuedPromptContent) => boolean;
  onSendAttempt: () => void;
}

// Composer supplies draft content and UI feedback, not persistence or execution permission.
export function useQueuedPrompt(
  pendingQueueKey: string | null,
  { isStreaming, activeTurnId, completedTurnIds = EMPTY_COMPLETED_TURN_IDS }: WaitingRun,
  { disabled, onSend, validate, onSendAttempt }: QueuedPromptDelivery,
  temporaryChatId?: string,
) {
  const queue = useContext(QueuedGuidanceContext);
  const storageKey = queue.storageKey(pendingQueueKey);
  const store = useMemo(
    () => queuedPromptStoreFor(storageKey, temporaryChatId, queue),
    [queue, storageKey, temporaryChatId],
  );
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const queuedPrompt = snapshot.prompt;
  const hasPrompt = !!queuedPrompt;
  useEffect(() => {
    if (!temporaryChatId) return;
    queue.publishTemporary(temporaryChatId, hasPrompt);
  }, [queue, hasPrompt, temporaryChatId]);
  const setQueuedPrompt = store.set;
  const interactionDisabled = disabled || snapshot.sending;
  const queuedPromptCounterRef = useRef(0);
  const queueIdentity = pendingQueueKey ?? (temporaryChatId ? `temporary:${temporaryChatId}` : null);
  const previousKey = useRef(queueIdentity);

  // Prepare the complete message without publishing it, for validation or return to the editor.
  const collect = useCallback((content: QueuedPromptContent): QueuedPrompt => {
    queuedPromptCounterRef.current += 1;
    const prompt: QueuedPrompt = {
      id: `queued-prompt-${Date.now()}-${queuedPromptCounterRef.current}`,
      text: content.anchors?.length ? content.text : content.text.trim(),
      anchors: content.anchors,
      autoSendPageId: pageId(queue),
      images: content.images,
      ...(activeTurnId ? { autoAfterTurnId: activeTurnId } : {}),
      ...(content.quotedContext ? { quotedContext: content.quotedContext } : {}),
      sessionMentions: content.sessionMentions,
      ...(content.cliApps?.length ? { cliApps: content.cliApps } : {}),
      ...(content.mcpPresets?.length ? { mcpPresets: content.mcpPresets } : {}),
    };
    return queuedPrompt ? mergeQueuedPrompt(queuedPrompt, prompt) : prompt;
  }, [activeTurnId, queuedPrompt, queue]);

  const enqueue = useCallback((prompt: QueuedPrompt): boolean => {
    if (!validate(prompt)) return false;
    setQueuedPrompt(prompt);
    return true;
  }, [setQueuedPrompt, validate]);

  const clear = useCallback(() => {
    setQueuedPrompt(null);
  }, [setQueuedPrompt]);

  const pause = store.pause;

  const send = useCallback(
    (prompt: QueuedPrompt, extraOptions?: SendOptions) => {
      if (interactionDisabled) return;
      if (!validate(prompt)) {
        setQueuedPrompt(pausePrompt(prompt));
        return;
      }
      const text = attachmentCaption(prompt.text, prompt.anchors, prompt.images).trim();
      const queuedImages = queuedImagesToSendImages(prompt.images);
      const quotedContext = quoteText(prompt.quotedContext ?? null);
      const options: SendOptions | undefined = (
        extraOptions
        || quotedContext
        || prompt.sessionMentions?.length
        || prompt.cliApps?.length
        || prompt.mcpPresets?.length
        || isStreaming
      )
        ? {
            ...extraOptions,
            ...(quotedContext ? { quotedContext } : {}),
            ...(prompt.sessionMentions?.length ? { sessionMentions: prompt.sessionMentions } : {}),
            ...(prompt.cliApps?.length ? { cliApps: prompt.cliApps } : {}),
            ...(prompt.mcpPresets?.length ? { mcpPresets: prompt.mcpPresets } : {}),
            ...(isStreaming ? { continueActiveTurn: true } : {}),
          }
        : undefined;
      const attempted = store.send(queuedPrompt, prompt, () => (
        options ? onSend(text, queuedImages, options)
          : queuedImages?.length ? onSend(text, queuedImages)
          : onSend(text)
      ));
      if (attempted) onSendAttempt();
    },
    [interactionDisabled, isStreaming, onSend, onSendAttempt, store, validate, setQueuedPrompt, queuedPrompt],
  );

  useEffect(() => {
    const switched = previousKey.current !== queueIdentity;
    previousKey.current = queueIdentity;
    const ready = store.observe({ isStreaming, activeTurnId, completedTurnIds }, interactionDisabled || switched);
    if (ready && ready === queuedPrompt) send(ready);
  }, [activeTurnId, completedTurnIds, interactionDisabled, send, isStreaming, queueIdentity, queuedPrompt, store]);

  return { snapshot, collect, enqueue, clear, pause, send };
}
