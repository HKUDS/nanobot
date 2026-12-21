export type ComposerIdentityState =
  | {
      readonly phase: "welcome";
      readonly epoch: number;
      readonly draftKey: string;
      readonly opening: boolean;
    }
  | {
      readonly phase: "claimed";
      readonly epoch: number;
      readonly chatId: string;
    }
  | {
      readonly phase: "session";
      readonly epoch: number;
      readonly draftKey: string;
    };

export interface ComposerIdentityInput {
  sessionChatId: string | null;
  draftKey: string;
  opening: boolean;
  landingChat: boolean;
}

export function createComposerIdentityState({
  sessionChatId,
  draftKey,
  opening,
}: Omit<ComposerIdentityInput, "landingChat">): ComposerIdentityState {
  if (sessionChatId === null) {
    return { phase: "welcome", epoch: 0, draftKey, opening };
  }
  return { phase: "session", epoch: 0, draftKey };
}

export function nextComposerIdentityState(
  current: ComposerIdentityState,
  { sessionChatId, draftKey, opening, landingChat }: ComposerIdentityInput,
): ComposerIdentityState {
  if (sessionChatId === null) {
    if (current.phase === "welcome" && current.draftKey === draftKey) {
      const nextOpening = current.opening || opening;
      return nextOpening === current.opening
        ? current
        : { ...current, opening: nextOpening };
    }
    return {
      phase: "welcome",
      epoch: current.epoch + 1,
      draftKey,
      opening,
    };
  }
  if (current.phase === "welcome" && current.opening && landingChat) {
    return {
      phase: "claimed",
      epoch: current.epoch,
      chatId: sessionChatId,
    };
  }
  if (current.phase === "claimed" && current.chatId === sessionChatId) {
    return current;
  }
  if (current.phase === "session" && current.draftKey === draftKey) {
    return current;
  }
  return {
    phase: "session",
    epoch: current.epoch,
    draftKey,
  };
}

export function composerReactKey(
  state: ComposerIdentityState,
  restoreRevision: number,
): string {
  return state.phase === "session"
    ? `${state.draftKey}:${restoreRevision}`
    : `welcome:${state.epoch}:${restoreRevision}`;
}
