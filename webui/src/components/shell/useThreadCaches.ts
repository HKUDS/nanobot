import { useEffect, useMemo, useRef, useState } from "react";
import type { ComposerDraftStore } from "@/lib/composer-draft";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { FilePreviewStore } from "@/hooks/useFilePreviewState";
import type { ChatSummary } from "@/lib/types";

interface ThreadCachesOptions {
  pendingTemporaryDiscardsRef: React.MutableRefObject<Map<string, { session: ChatSummary; wasDisconnected: boolean }>>;
  temporarySessionList: ChatSummary[];
  draftStore: ComposerDraftStore;
}

export function useThreadCaches({ pendingTemporaryDiscardsRef, temporarySessionList, draftStore }: ThreadCachesOptions) {
  const temporaryChatIds = useMemo(
    () => temporarySessionList.map((session) => session.chatId),
    [temporarySessionList],
  );
  // Pane shells can unmount during navigation. Keep replay state for this app
  // session, pinning temporary chats because they cannot reload disk history.
  const retainedTemporaryChatIdsRef = useRef(new Set<string>());
  const [filePreviewStore] = useState(() => new FilePreviewStore());
  const [threadMessageCache] = useState(() => new ThreadMessageCache(
    (key) => retainedTemporaryChatIdsRef.current.has(key),
  ));
  useEffect(() => {
    const retained = new Set([
      ...temporaryChatIds,
      ...[...pendingTemporaryDiscardsRef.current.values()].map((entry) => entry.session.chatId),
    ]);
    for (const chatId of retainedTemporaryChatIdsRef.current) {
      if (!retained.has(chatId)) {
        threadMessageCache.delete(chatId);
        filePreviewStore.delete(`websocket:${chatId}`);
        draftStore.delete(`websocket:${chatId}`);
      }
    }
    retainedTemporaryChatIdsRef.current = retained;
  }, [temporaryChatIds, threadMessageCache, filePreviewStore, draftStore]);

  return {
    temporaryChatIds, retainedTemporaryChatIdsRef, filePreviewStore, threadMessageCache,
  };
}
