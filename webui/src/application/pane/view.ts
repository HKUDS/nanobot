// An opening history key can start a stream before the session exists. It
// cannot own file tabs. Temporary chats, conversely, can own tabs but no history.
export function paneTarget(
  session: { key: string; chatId: string; kind?: string } | null,
  openingHistoryKey: string | null,
  temporary: boolean,
) {
  const chatId = session?.chatId ?? null;
  const channelSession = session?.kind === "channel";
  return {
    chatId, channelSession, temporary,
    streamChatId: chatId ?? (openingHistoryKey?.startsWith("websocket:") ? openingHistoryKey.slice("websocket:".length) : null),
    historyKey: temporary ? null : session?.key ?? openingHistoryKey,
    previewSessionKey: channelSession ? null : session?.key ?? null,
    waitingForSession: !!openingHistoryKey && !session,
    welcome: !session && !openingHistoryKey,
  };
}

export type PaneTarget = ReturnType<typeof paneTarget>;

interface ViewInput {
  target: PaneTarget;
  draftKey: string;
  openingDraftKey?: string;
  landingChatId: string | null;
  hasOpeningPrompt: boolean;
  hasMessages: boolean;
  loading: boolean;
  failed: boolean;
}

export interface PaneIdentity {
  draftKey: string;
  form: number;
  coldStart: boolean;
}

export function paneView(previous: PaneIdentity | null, {
  target, draftKey, openingDraftKey, landingChatId, hasOpeningPrompt, hasMessages, loading, failed,
}: ViewInput) {
  const opening = target.welcome && openingDraftKey === draftKey;
  const landingChat = !!target.chatId && target.chatId === landingChatId;
  const showFirstPrompt = (opening || landingChat) && hasOpeningPrompt;
  const empty = !showFirstPrompt && !hasMessages;
  const initialHistoryFailed = !target.welcome && failed && empty && !loading;
  // Ignore the previous topic's snapshot while navigating to the welcome view.
  const showHeroComposer = target.welcome ? !showFirstPrompt : empty && !loading && !initialHistoryFailed;

  // Assigning the first chat ID transfers the same form. Once the conversation
  // has mounted, a subsequent load must not replace it with a cold placeholder.
  const transfer = landingChat && openingDraftKey === previous?.draftKey;
  const form = previous ? previous.form + Number(previous.draftKey !== draftKey && !transfer) : 0;
  const coldStart = (previous?.coldStart ?? true) && loading && empty;
  const identity = previous?.draftKey === draftKey && previous.coldStart === coldStart
    ? previous : { draftKey, form, coldStart };
  return {
    identity, opening, landingChat, showFirstPrompt, initialHistoryFailed, showHeroComposer,
    welcomeViewport: coldStart || (target.welcome && showHeroComposer),
  };
}

export function isInlineComposer(portaled: boolean, multiple: boolean, active: boolean, sidebarOpen: boolean) {
  return !portaled || (!multiple && sidebarOpen && active);
}
