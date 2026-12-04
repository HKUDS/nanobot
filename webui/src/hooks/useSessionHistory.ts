import { useNanobotStream } from "@/hooks/useNanobotStream";

export function useSessionHistory(key: string | null) {
  const { messages, messagesKey, messagesReady, history, refreshHistory, loadOlder } = useNanobotStream(
    null, undefined, false, undefined, undefined, undefined, { key },
  );
  return { messages, messagesKey, messagesReady, ...history, refresh: refreshHistory, loadOlder };
}
