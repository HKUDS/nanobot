import { forwardRef, type ComponentProps } from "react";

import { MessageEditingProvider } from "@/components/thread/MessageEditing";
import { ThreadViewport, type ThreadViewportHandle } from "@/components/thread/ThreadViewport";
import type { UIMessage } from "@/lib/types";

export interface ThreadConversationViewportProps extends ComponentProps<typeof ThreadViewport> {
  editingChatId: string | null;
  editingBusy: boolean;
  editingEnabled: boolean;
  editingHistoryVersion: number;
  editingLastMessage?: UIMessage;
  editingRefreshHistory: () => void;
  editingOnBegin: (messageId: string) => void;
}

export const ThreadConversationViewport = forwardRef<ThreadViewportHandle, ThreadConversationViewportProps>(
  function ThreadConversationViewport(
    {
      editingChatId,
      editingBusy,
      editingEnabled,
      editingHistoryVersion,
      editingLastMessage,
      editingRefreshHistory,
      editingOnBegin,
      ...viewportProps
    },
    ref,
  ) {
    return (
      <MessageEditingProvider
        chatId={editingChatId}
        busy={editingBusy}
        enabled={editingEnabled}
        historyVersion={editingHistoryVersion}
        lastMessage={editingLastMessage}
        refreshHistory={editingRefreshHistory}
        onBegin={editingOnBegin}
      >
        <ThreadViewport ref={ref} {...viewportProps} />
      </MessageEditingProvider>
    );
  },
);
