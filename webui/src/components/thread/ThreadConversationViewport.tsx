import { forwardRef, type ComponentProps } from "react";
import type { AnswerStream } from "@/application/thread/thread-session";
import { MessageEditingProvider } from "./MessageEditing";
import { AnswerStreamContext } from "./streaming-answer";
import { ThreadViewport, type ThreadViewportHandle } from "./ThreadViewport";

export interface ThreadConversationViewportProps extends ComponentProps<typeof ThreadViewport> {
  answerStream?: AnswerStream;
  editing: Omit<ComponentProps<typeof MessageEditingProvider>, "children">;
}

export const ThreadConversationViewport = forwardRef<ThreadViewportHandle, ThreadConversationViewportProps>(
  function ThreadConversationViewport({ answerStream, editing, ...viewportProps }, ref) {
    return (
      <MessageEditingProvider {...editing}>
        <AnswerStreamContext.Provider value={answerStream}>
          <ThreadViewport ref={ref} {...viewportProps} />
        </AnswerStreamContext.Provider>
      </MessageEditingProvider>
    );
  },
);
